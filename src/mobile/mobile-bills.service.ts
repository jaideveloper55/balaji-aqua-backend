import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CompanyType,
  CustomerStatus,
  InvoiceStatus,
  InvoiceType,
  JarEntryType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import {
  DeliveryOrdersService,
  type PricedLine,
} from '../delivery-orders/delivery-orders.service';
import {
  dayToDate,
  endOfDayIST,
  todayIST,
} from '../delivery-orders/delivery-time';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { CreateMobileBillDto } from './dto/create-mobile-bill.dto';
import {
  paymentParts,
  round2,
  saveOnce,
  sinceMidnight,
  totalOf,
  visibleTo,
} from './mobile-shared';

const billInclude = {
  invoice: {
    include: {
      items: true,
      customer: { select: { id: true, name: true, phone: true } },
      company: { select: { type: true } },
      createdBy: { select: { firstName: true, lastName: true } },
    },
  },
} satisfies Prisma.MobileBillInclude;

type BillRow = Prisma.MobileBillGetPayload<{ include: typeof billInclude }>;

const MAX_DUE_DAYS = 366;

/** Checked here, not in the DTO: "today" is the day in India. */
const dueDateOf = (day: string): string => {
  const days =
    (dayToDate(day).getTime() - dayToDate(todayIST()).getTime()) / 86_400_000;
  if (days < 0) throw new BadRequestException('The due date has passed');
  if (days > MAX_DUE_DAYS) {
    throw new BadRequestException('The due date must be within a year');
  }
  return endOfDayIST(day).toISOString();
};

/** The receipt the app shows and shares. */
const toReceipt = (b: BillRow) => ({
  id: b.invoice.id,
  invoiceNo: b.invoice.invoiceNumber,
  createdAt: b.createdAt,
  createdByName: `${b.invoice.createdBy.firstName} ${b.invoice.createdBy.lastName}`,
  cancelled: b.invoice.status === InvoiceStatus.CANCELLED,
  customerId: b.invoice.customerId,
  customerName: b.invoice.customer?.name ?? b.invoice.walkInName ?? '',
  customerPhone: b.invoice.customer?.phone ?? b.invoice.walkInPhone ?? '',
  lines: b.invoice.items.map((i) => ({
    name: i.productName,
    unit: i.unit,
    qty: i.quantity,
    unitPrice: i.unitPrice,
    lineTotal: i.lineTotal,
  })),
  subtotal: b.invoice.totalAmount,
  previousDue: b.previousDue,
  payments: paymentParts(b), // cash and/or UPI; none = credit
  received: totalOf(paymentParts(b)),
  // Not the saved balanceAfter: the office may have corrected the total since then
  balanceAfter: round2(b.previousDue + b.invoice.totalAmount - b.cash - b.upi),
  // "YYYY-MM-DD", only while part of this bill was left on credit
  dueDate:
    b.invoice.dueDate && round2(b.invoice.totalAmount - b.cash - b.upi) > 0
      ? todayIST(b.invoice.dueDate)
      : null,
  jars:
    b.invoice.company.type === CompanyType.WATER_PLANT
      ? { given: b.jarsGiven, returned: b.jarsReturned, after: b.jarsAfter }
      : null,
});

@Injectable()
export class MobileBillsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly orders: DeliveryOrdersService,
  ) {}

  /** Bills made today (India time), newest first. */
  async findToday(companyId: string, user: JwtPayload) {
    const bills = await this.prisma.mobileBill.findMany({
      where: {
        ...visibleTo(companyId, user),
        createdAt: sinceMidnight(),
      },
      include: billInclude,
      orderBy: { createdAt: 'desc' },
    });
    return bills.map(toReceipt);
  }

  /** One bill, by its invoice id. */
  async findOne(invoiceId: string, companyId: string, user: JwtPayload) {
    const bill = await this.prisma.mobileBill.findFirst({
      where: { ...visibleTo(companyId, user), invoiceId },
      include: billInclude,
    });
    if (!bill) throw new NotFoundException('Bill not found');
    return toReceipt(bill);
  }

  /** One transaction for everything, so a failure leaves nothing half saved. */
  create(dto: CreateMobileBillDto, companyId: string, user: JwtPayload) {
    return saveOnce(
      () => this.findSaved(dto, companyId, user),
      async () => {
        const bill = await this.prisma.$transaction(
          (tx) => this.save(tx, dto, companyId, user),
          { timeout: 15_000 },
        );
        // Low-stock alerts only after commit, like Billing does
        this.billing.notifyInvoiceStock(
          dto.items.map((i) => i.productId),
          companyId,
        );
        return toReceipt(bill);
      },
    );
  }

  private async findSaved(
    dto: CreateMobileBillDto,
    companyId: string,
    user: JwtPayload,
  ) {
    const bill = await this.prisma.mobileBill.findUnique({
      where: {
        companyId_clientRequestId: {
          companyId,
          clientRequestId: dto.clientRequestId,
        },
      },
      include: billInclude,
    });
    if (!bill) return null;
    if (bill.createdById !== user.sub) {
      throw new ConflictException('This bill id is already used');
    }
    return toReceipt(bill);
  }

  private async save(
    tx: Prisma.TransactionClient,
    dto: CreateMobileBillDto,
    companyId: string,
    user: JwtPayload,
  ): Promise<BillRow> {
    const { customerId } = dto;
    if (!customerId) return this.saveWalkIn(tx, dto, companyId, user);
    if (dto.walkIn) {
      throw new BadRequestException('Send a customer or a walk-in, not both');
    }

    const order = dto.orderId
      ? await this.orders.openForDelivery(tx, dto.orderId, companyId, user)
      : null;
    if (order && order.customerId !== customerId) {
      throw new BadRequestException('This order is for another customer');
    }

    // Same lock order as payments in Billing: open bills first, then the customer
    await this.billing.lockOpenInvoices(tx, companyId, customerId);
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} AND "companyId" = ${companyId} FOR UPDATE`;
    const customer = await tx.customer.findFirst({
      where: { id: customerId, companyId },
      select: {
        status: true,
        outstandingBalance: true,
        jarsHeld: true,
        company: { select: { type: true } },
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    if (!order && customer.status === CustomerStatus.INACTIVE) {
      throw new BadRequestException('This customer is inactive');
    }

    const { lines, total } = await this.priceBill(
      tx,
      dto,
      companyId,
      order?.items ?? [],
    );

    const previousDue = round2(customer.outstandingBalance);
    const parts = paymentParts(dto.payment);
    const received = totalOf(parts);
    const payable = Math.max(0, round2(previousDue + total));
    if (received > payable) {
      throw new BadRequestException(
        `₹${received} is more than the customer owes (₹${payable})`,
      );
    }

    // Beverage companies have no returnable jars
    const tracksJars = customer.company.type === CompanyType.WATER_PLANT;
    const jarsGiven = tracksJars ? dto.jarsGiven : 0;
    const jarsReturned = tracksJars ? dto.jarsReturned : 0;
    const jarsAfter = customer.jarsHeld + jarsGiven - jarsReturned;
    if (jarsAfter < 0) {
      throw new BadRequestException(
        `The customer has only ${customer.jarsHeld + jarsGiven} jars to return`,
      );
    }

    await this.orders.assertStock(tx, companyId, lines);
    const invoice = await this.billing.createInvoice(
      {
        invoiceType: InvoiceType.SALE,
        customerId,
        gstEnabled: false,
        notes: order ? `Delivery ${order.orderNo}` : 'Mobile bill',
        dueDate:
          dto.dueDate && received < total ? dueDateOf(dto.dueDate) : undefined,
        items: lines.map((l) => ({
          productId: l.productId,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
        })),
      },
      companyId,
      user.sub,
      tx,
      order ? 'DEL' : 'INV',
    );

    // This bill first; anything more pays the oldest dues
    let billDue = invoice.totalAmount;
    for (const { method: paymentMode, amount } of parts) {
      const forThisBill = Math.min(amount, billDue);
      const forOldDues = round2(amount - forThisBill);
      billDue = round2(billDue - forThisBill);
      const pay = (to: { invoiceId?: string; amount: number }) =>
        this.billing.recordPayment(
          tx,
          { customerId, paymentMode, ...to },
          companyId,
          user.sub,
        );
      if (forThisBill > 0) {
        await pay({ invoiceId: invoice.id, amount: forThisBill });
      }
      if (forOldDues > 0) await pay({ amount: forOldDues });
    }

    if (jarsAfter !== customer.jarsHeld) {
      await tx.customer.update({
        where: { id: customerId },
        data: { jarsHeld: jarsAfter },
      });
    }
    if (jarsGiven + jarsReturned > 0) {
      // Shows the visit in Jar Tracking
      await tx.jarEntry.create({
        data: {
          type: JarEntryType.VISIT,
          date: dayToDate(todayIST()),
          given: jarsGiven,
          collected: jarsReturned,
          customerId,
          driverId: user.sub,
          invoiceId: invoice.id,
          companyId,
          createdById: user.sub,
        },
      });
    }
    if (order) {
      await this.orders.markDelivered(tx, order.id, invoice.id, user.sub);
    }

    return tx.mobileBill.create({
      data: {
        companyId,
        createdById: user.sub,
        clientRequestId: dto.clientRequestId,
        invoiceId: invoice.id,
        cash: dto.payment.cash,
        upi: dto.payment.upi,
        previousDue,
        balanceAfter: round2(previousDue + total - received),
        jarsGiven,
        jarsReturned,
        jarsAfter,
      },
      include: billInclude,
    });
  }

  /** No account: usual prices, no jars, and paid in full because nobody could collect dues. */
  private async saveWalkIn(
    tx: Prisma.TransactionClient,
    dto: CreateMobileBillDto,
    companyId: string,
    user: JwtPayload,
  ): Promise<BillRow> {
    if (!dto.walkIn) throw new BadRequestException('Enter the customer name');
    if (dto.orderId) {
      throw new BadRequestException('An order needs its own customer');
    }

    const { lines, total } = await this.priceBill(tx, dto, companyId, []);
    const parts = paymentParts(dto.payment);
    const received = totalOf(parts);
    if (Math.abs(received - total) >= 0.01) {
      throw new BadRequestException(
        `A walk-in bill must be fully paid: ₹${total}, not ₹${received}`,
      );
    }

    await this.orders.assertStock(tx, companyId, lines);
    const invoice = await this.billing.createInvoice(
      {
        invoiceType: InvoiceType.WALK_IN,
        walkInName: dto.walkIn.name,
        walkInPhone: dto.walkIn.phone,
        gstEnabled: false,
        notes: 'Mobile bill',
        items: lines.map((l) => ({
          productId: l.productId,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
        })),
      },
      companyId,
      user.sub,
      tx,
    );
    for (const { method: paymentMode, amount } of parts) {
      await this.billing.recordPayment(
        tx,
        { invoiceId: invoice.id, paymentMode, amount },
        companyId,
        user.sub,
      );
    }

    return tx.mobileBill.create({
      data: {
        companyId,
        createdById: user.sub,
        clientRequestId: dto.clientRequestId,
        invoiceId: invoice.id,
        cash: dto.payment.cash,
        upi: dto.payment.upi,
        previousDue: 0,
        balanceAfter: 0,
      },
      include: billInclude,
    });
  }

  /** Ordered products keep the price they were booked at; everything else is today's price. */
  private async priceBill(
    tx: Prisma.TransactionClient,
    dto: CreateMobileBillDto,
    companyId: string,
    booked: PricedLine[],
  ): Promise<{ lines: PricedLine[]; total: number }> {
    const bookedById = new Map(booked.map((l) => [l.productId, l]));
    const extras = await this.orders.priceLines(
      tx,
      companyId,
      dto.customerId ?? null,
      dto.items
        .filter((i) => !bookedById.has(i.productId))
        .map((i) => ({ productId: i.productId, quantity: i.qty })),
    );
    const extraById = new Map(extras.map((l) => [l.productId, l]));
    const lines = dto.items.map((i) => ({
      ...(bookedById.get(i.productId) ?? extraById.get(i.productId))!,
      quantity: i.qty,
    }));

    const total = round2(
      lines.reduce((sum, l) => sum + round2(l.quantity * l.unitPrice), 0),
    );
    if (Math.abs(total - dto.expectedTotal) >= 0.01) {
      throw new ConflictException(
        `Prices have changed: this bill is now ₹${total}. Go back and check it.`,
      );
    }
    return { lines, total };
  }
}

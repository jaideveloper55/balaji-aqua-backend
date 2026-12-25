import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CompanyType,
  CustomerStatus,
  InvoiceType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import {
  DeliveryOrdersService,
  type PricedLine,
} from '../delivery-orders/delivery-orders.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { CreateMobileBillDto } from './dto/create-mobile-bill.dto';

const billInclude = {
  invoice: {
    include: {
      items: true,
      customer: { select: { id: true, name: true, phone: true } },
      company: { select: { type: true } },
    },
  },
} satisfies Prisma.MobileBillInclude;

type BillRow = Prisma.MobileBillGetPayload<{ include: typeof billInclude }>;

const round2 = (n: number) => Math.round(n * 100) / 100;
const isUniqueViolation = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/** The receipt the app shows and shares. */
const toReceipt = (b: BillRow) => ({
  id: b.invoice.id,
  invoiceNo: b.invoice.invoiceNumber,
  createdAt: b.createdAt,
  customerId: b.invoice.customerId,
  customerName: b.invoice.customer?.name ?? '',
  customerPhone: b.invoice.customer?.phone ?? '',
  lines: b.invoice.items.map((i) => ({
    name: i.productName,
    unit: i.unit,
    qty: i.quantity,
    unitPrice: i.unitPrice,
    lineTotal: i.lineTotal,
  })),
  subtotal: b.invoice.totalAmount,
  previousDue: b.previousDue,
  method: b.method,
  received: b.received,
  balanceAfter: b.balanceAfter,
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

  /**
   * One transaction for everything, so a failure leaves nothing half saved.
   * The phone may send the same bill again after a lost reply: it gets the first one back.
   */
  async create(dto: CreateMobileBillDto, companyId: string, user: JwtPayload) {
    const { method, amount } = dto.payment;
    if (method === 'CREDIT' ? amount !== 0 : amount <= 0) {
      throw new BadRequestException(
        method === 'CREDIT'
          ? 'A credit bill cannot have a received amount'
          : 'Enter the amount received, or choose Credit',
      );
    }

    const before = await this.findSaved(dto, companyId, user);
    if (before) return before;

    for (let attempt = 1; ; attempt++) {
      try {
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
      } catch (e) {
        // The same bill, sent twice at once: the other one may have won
        const saved = await this.findSaved(dto, companyId, user);
        if (saved) return saved;
        // Two bills took the same invoice number: try the next one
        if (isUniqueViolation(e) && attempt < 3) continue;
        throw e;
      }
    }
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
    const order = dto.orderId
      ? await this.orders.openForDelivery(tx, dto.orderId, companyId, user)
      : null;
    if (order && order.customerId !== dto.customerId) {
      throw new BadRequestException('This order is for another customer');
    }

    // Same lock order as payments in Billing: open bills first, then the customer
    await this.billing.lockOpenInvoices(tx, companyId, dto.customerId);
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${dto.customerId} AND "companyId" = ${companyId} FOR UPDATE`;
    const customer = await tx.customer.findFirst({
      where: { id: dto.customerId, companyId },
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

    const lines = await this.priceBill(tx, dto, companyId, order?.items ?? []);
    const total = round2(
      lines.reduce((sum, l) => sum + round2(l.quantity * l.unitPrice), 0),
    );
    if (Math.abs(total - dto.expectedTotal) >= 0.01) {
      throw new ConflictException(
        `Prices have changed: this bill is now ₹${total}. Go back and check it.`,
      );
    }

    const previousDue = round2(customer.outstandingBalance);
    const received = dto.payment.amount;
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
        customerId: dto.customerId,
        gstEnabled: false,
        notes: order ? `Delivery ${order.orderNo}` : 'Mobile bill',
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

    // This bill first; anything more pays the oldest dues
    const forThisBill = Math.min(received, invoice.totalAmount);
    const forOldDues = round2(received - forThisBill);
    const paymentMode = dto.payment.method;
    if (forThisBill > 0) {
      await this.billing.recordPayment(
        tx,
        {
          customerId: dto.customerId,
          invoiceId: invoice.id,
          amount: forThisBill,
          paymentMode,
        },
        companyId,
        user.sub,
      );
    }
    if (forOldDues > 0) {
      await this.billing.recordPayment(
        tx,
        { customerId: dto.customerId, amount: forOldDues, paymentMode },
        companyId,
        user.sub,
      );
    }

    if (jarsAfter !== customer.jarsHeld) {
      await tx.customer.update({
        where: { id: dto.customerId },
        data: { jarsHeld: jarsAfter },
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
        method: paymentMode,
        received,
        previousDue,
        balanceAfter: round2(previousDue + total - received),
        jarsGiven,
        jarsReturned,
        jarsAfter,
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
  ): Promise<PricedLine[]> {
    const bookedById = new Map(booked.map((l) => [l.productId, l]));
    const extras = await this.orders.priceLines(
      tx,
      companyId,
      dto.customerId,
      dto.items
        .filter((i) => !bookedById.has(i.productId))
        .map((i) => ({ productId: i.productId, quantity: i.qty })),
    );
    const extraById = new Map(extras.map((l) => [l.productId, l]));
    return dto.items.map((i) => ({
      ...(bookedById.get(i.productId) ?? extraById.get(i.productId))!,
      quantity: i.qty,
    }));
  }
}

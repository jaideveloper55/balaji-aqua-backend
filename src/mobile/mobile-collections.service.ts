import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CompanyType, JarEntryType, Prisma } from '@prisma/client';
import { BillingService } from '../billing/billing.service';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import { dayToDate, todayIST } from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { CreateMobileCollectionDto } from './dto/create-mobile-collection.dto';
import {
  paymentParts,
  round2,
  saveOnce,
  sinceMidnight,
  totalOf,
  visibleTo,
} from './mobile-shared';

const include = {
  customer: { select: { name: true, phone: true } },
  createdBy: { select: { firstName: true, lastName: true } },
  payments: {
    select: { amount: true, paymentMode: true },
    orderBy: { createdAt: 'asc' },
  },
  jarEntry: { select: { collected: true } },
} satisfies Prisma.MobileCollectionInclude;

type Row = Prisma.MobileCollectionGetPayload<{ include: typeof include }>;

const toView = (c: Row) => {
  const payments = c.payments.map((p) => ({
    method: p.paymentMode,
    amount: p.amount,
  }));
  const received = totalOf(payments);
  const jarsReturned = c.jarEntry?.collected ?? 0;
  return {
    id: c.id,
    createdAt: c.createdAt,
    createdByName: `${c.createdBy.firstName} ${c.createdBy.lastName}`,
    customerId: c.customerId,
    customerName: c.customer.name,
    customerPhone: c.customer.phone,
    previousDue: c.previousDue,
    payments, // none = only jars
    received,
    balanceAfter: round2(c.previousDue - received),
    jarsReturned,
    jarsAfter: c.previousJars - jarsReturned,
  };
};

// Old dues and empty jars collected without a sale.
@Injectable()
export class MobileCollectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
  ) {}

  /** Newest first. Without the ones the office deleted. */
  async findToday(companyId: string, user: JwtPayload) {
    const rows = await this.prisma.mobileCollection.findMany({
      where: {
        ...visibleTo(companyId, user),
        createdAt: sinceMidnight(),
        OR: [{ payments: { some: {} } }, { jarEntryId: { not: null } }],
      },
      include,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toView);
  }

  async findOne(id: string, companyId: string, user: JwtPayload) {
    const row = await this.prisma.mobileCollection.findFirst({
      where: {
        ...visibleTo(companyId, user),
        id,
        OR: [{ payments: { some: {} } }, { jarEntryId: { not: null } }],
      },
      include,
    });
    if (!row) throw new NotFoundException('Collection not found');
    return toView(row);
  }

  create(dto: CreateMobileCollectionDto, companyId: string, user: JwtPayload) {
    if (paymentParts(dto.payment).length + dto.jarsReturned === 0) {
      throw new BadRequestException('Enter the money or the jars collected');
    }
    return saveOnce(
      () => this.findSaved(dto.clientRequestId, companyId, user),
      () =>
        this.prisma.$transaction(
          async (tx) => toView(await this.save(tx, dto, companyId, user)),
          { timeout: 15_000 },
        ),
    );
  }

  private async findSaved(
    clientRequestId: string,
    companyId: string,
    user: JwtPayload,
  ) {
    const row = await this.prisma.mobileCollection.findUnique({
      where: { companyId_clientRequestId: { companyId, clientRequestId } },
      include,
    });
    if (row && row.createdById !== user.sub) {
      throw new ConflictException('This collection id is already used');
    }
    return row && toView(row);
  }

  private async save(
    tx: Prisma.TransactionClient,
    dto: CreateMobileCollectionDto,
    companyId: string,
    user: JwtPayload,
  ): Promise<Row> {
    const { customerId, jarsReturned } = dto;
    const parts = paymentParts(dto.payment);
    const received = totalOf(parts);

    // Same lock order as payments in Billing: open bills first, then the customer
    await this.billing.lockOpenInvoices(tx, companyId, customerId);
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} AND "companyId" = ${companyId} FOR UPDATE`;
    const customer = await tx.customer.findFirst({
      where: { id: customerId, companyId },
      select: {
        outstandingBalance: true,
        jarsHeld: true,
        company: { select: { type: true } },
      },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const previousDue = round2(customer.outstandingBalance);
    if (received > 0 && received > previousDue) {
      throw new BadRequestException(
        `₹${received} is more than the customer owes (₹${Math.max(0, previousDue)})`,
      );
    }
    if (jarsReturned > 0 && customer.company.type !== CompanyType.WATER_PLANT) {
      throw new BadRequestException('Jars are only for the water plant');
    }
    if (jarsReturned > customer.jarsHeld) {
      throw new BadRequestException(
        `The customer has only ${customer.jarsHeld} jars to return`,
      );
    }

    let jarEntryId: string | undefined;
    if (jarsReturned > 0) {
      await tx.customer.update({
        where: { id: customerId },
        data: { jarsHeld: { decrement: jarsReturned } },
      });
      const entry = await tx.jarEntry.create({
        data: {
          type: JarEntryType.VISIT,
          date: dayToDate(todayIST()),
          collected: jarsReturned,
          customerId,
          driverId: user.sub,
          companyId,
          createdById: user.sub,
        },
      });
      jarEntryId = entry.id;
    }

    const { id } = await tx.mobileCollection.create({
      data: {
        companyId,
        createdById: user.sub,
        clientRequestId: dto.clientRequestId,
        customerId,
        jarEntryId,
        previousDue,
        previousJars: customer.jarsHeld,
      },
    });
    // Without an invoice: Billing pays the oldest bills first
    for (const { method, amount } of parts) {
      const payment = await this.billing.recordPayment(
        tx,
        {
          customerId,
          amount,
          paymentMode: method,
          notes: 'Collected in the mobile app',
        },
        companyId,
        user.sub,
      );
      await tx.payment.update({
        where: { id: payment.id },
        data: { mobileCollectionId: id },
      });
    }
    return tx.mobileCollection.findUniqueOrThrow({ where: { id }, include });
  }
}

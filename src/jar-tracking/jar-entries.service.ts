import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CompanyType,
  JarEntry,
  JarEntryType,
  Prisma,
  Role,
} from '@prisma/client';
import { dateToDay, todayIST } from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { dayRange, parseDay } from '../production/production.mapper';
import { JarEntryDto } from './dto/create-jar-entries.dto';
import { QueryJarEntriesDto } from './dto/query-jar-entries.dto';
import {
  customerChange,
  JarMove,
  lowestBalance,
  plantChange,
} from './jar-math';
import { jarTotals } from './jar-totals';

type Tx = Prisma.TransactionClient;
type NewEntry = JarMove &
  Pick<JarEntry, 'date' | 'driverId' | 'notes' | 'companyId' | 'createdById'>;

const entryInclude = {
  customer: { select: { name: true } },
  driver: { select: { firstName: true, lastName: true } },
  invoice: { select: { invoiceNumber: true } },
} satisfies Prisma.JarEntryInclude;
type EntryRow = Prisma.JarEntryGetPayload<{ include: typeof entryInclude }>;

const NEWEST_FIRST = [
  { date: 'desc' },
  { createdAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.JarEntryOrderByWithRelationInput[];

const plural = (n: number) => `${n} ${n === 1 ? 'jar' : 'jars'}`;

/** DB row -> the frontend's `JarEntry`. */
const toEntryView = (e: EntryRow) => ({
  id: e.id,
  type: e.type.toLowerCase(),
  date: dateToDay(e.date),
  given: e.given,
  collected: e.collected,
  quantity: e.quantity,
  notes: e.notes ?? '',
  customerId: e.customerId,
  place:
    e.customer?.name ??
    (e.type === JarEntryType.VISIT ? 'Deleted customer' : 'Plant'),
  driver: e.driver ? `${e.driver.firstName} ${e.driver.lastName}`.trim() : null,
  billNo: e.invoice?.invoiceNumber ?? null,
});

// Every write changes Customer.jarsHeld in the same transaction as the entry.
@Injectable()
export class JarEntriesService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── LIST (newest first) ─────────────────────────────────────────────────
  async findAll(query: QueryJarEntriesDto, companyId: string) {
    const { page = 1, limit = 10, search, type, dateFrom, dateTo } = query;
    const text = { contains: search, mode: 'insensitive' as const };
    const where: Prisma.JarEntryWhereInput = {
      companyId,
      type,
      date: dayRange(dateFrom, dateTo),
      ...(search && {
        OR: [
          { customer: { name: text } },
          { driver: { OR: [{ firstName: text }, { lastName: text }] } },
          { notes: text },
        ],
      }),
    };
    const [total, rows] = await Promise.all([
      this.prisma.jarEntry.count({ where }),
      this.prisma.jarEntry.findMany({
        where,
        include: entryInclude,
        orderBy: NEWEST_FIRST,
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return {
      data: rows.map(toEntryView),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /** One customer's last 100 moves, each with the jars held after it. */
  async findForCustomer(customerId: string, companyId: string) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, companyId },
      select: { jarsHeld: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    const rows = await this.prisma.jarEntry.findMany({
      where: { customerId, companyId },
      include: entryInclude,
      orderBy: NEWEST_FIRST,
      take: 100,
    });
    // Walk back from today's balance, so older rows aren't needed
    let after = customer.jarsHeld;
    return rows.map((row) => {
      const view = { ...toEntryView(row), balance: after };
      after -= customerChange(row);
      return view;
    });
  }

  // ─── ADD ─────────────────────────────────────────────────────────────────
  async create(entries: JarEntryDto[], companyId: string, userId: string) {
    const rows = entries.map((dto) => this.toRow(dto, companyId, userId));

    return this.prisma.$transaction(async (tx) => {
      await this.lockPlant(tx, companyId);
      await this.assertDrivers(tx, rows, companyId);
      await this.assertPlantHas(tx, companyId, rows, 1);

      const customerIds = rows.flatMap((r) => r.customerId ?? []);
      for (const customerId of [...new Set(customerIds)].sort()) {
        await this.moveCustomer(tx, customerId, companyId, (saved) => [
          ...saved,
          ...rows.filter((r) => r.customerId === customerId),
        ]);
      }
      await tx.jarEntry.createMany({ data: rows });
      return { saved: rows.length };
    });
  }

  // ─── DELETE ──────────────────────────────────────────────────────────────
  async remove(id: string, companyId: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockPlant(tx, companyId);
      const entry = await tx.jarEntry.findFirst({
        where: { id, companyId },
        include: entryInclude,
      });
      if (!entry) throw new NotFoundException('Jar entry not found');
      if (entry.invoice) {
        throw new ConflictException(
          `This came from bill ${entry.invoice.invoiceNumber}. Cancel the bill to undo it.`,
        );
      }
      await this.assertPlantHas(tx, companyId, [entry], -1);
      if (entry.customerId) {
        await this.moveCustomer(tx, entry.customerId, companyId, (saved) =>
          saved.filter((e) => e.id !== id),
        );
      }
      await tx.jarEntry.delete({ where: { id } });
      return { message: 'Jar entry deleted successfully' };
    });
  }

  // ─── HELPERS ─────────────────────────────────────────────────────────────

  /** Checks one entry's fields against its type, and drops the ones it doesn't use. */
  private toRow(
    dto: JarEntryDto,
    companyId: string,
    createdById: string,
  ): NewEntry {
    const date = parseDay(dto.date);
    if (dto.date > todayIST()) {
      throw new BadRequestException("Date can't be in the future");
    }
    const visit = dto.type === JarEntryType.VISIT;
    const given = visit ? (dto.given ?? 0) : 0;
    const collected = visit ? (dto.collected ?? 0) : 0;
    const quantity = visit ? 0 : (dto.quantity ?? 0);

    if (visit && !dto.customerId) {
      throw new BadRequestException('Choose a customer');
    }
    if (given + collected + quantity === 0) {
      throw new BadRequestException('Enter at least 1 jar');
    }
    return {
      type: dto.type,
      date,
      given,
      collected,
      quantity,
      notes: dto.notes || null,
      customerId:
        dto.type === JarEntryType.ADDED ? null : dto.customerId || null,
      driverId: visit ? dto.driverId || null : null,
      companyId,
      createdById,
    };
  }

  /**
   * One jar change at a time per company, so two people can't give out the same jars.
   * NO KEY UPDATE: unrelated inserts that point at this company don't wait.
   */
  private async lockPlant(tx: Tx, companyId: string) {
    const [company] = await tx.$queryRaw<{ type: CompanyType }[]>`
      SELECT type::text AS type FROM companies WHERE id = ${companyId} FOR NO KEY UPDATE`;
    if (company?.type !== CompanyType.WATER_PLANT) {
      throw new BadRequestException('Jar tracking is only for the water plant');
    }
  }

  /** `sign` -1 undoes the moves. Bringing jars in is always allowed. */
  private async assertPlantHas(
    tx: Tx,
    companyId: string,
    moves: JarMove[],
    sign: 1 | -1,
  ) {
    const change = sign * moves.reduce((sum, m) => sum + plantChange(m), 0);
    if (change >= 0) return;
    const { inPlant } = await jarTotals(tx, companyId);
    if (inPlant + change < 0) {
      const left = Math.max(0, inPlant);
      throw new ConflictException({
        statusCode: 409,
        where: 'plant',
        message:
          sign === 1
            ? `Only ${plural(left)} in the plant. If you have more, add them under New jars first.`
            : `Some of these jars are already out. Only ${plural(left)} left in the plant.`,
      });
    }
  }

  /**
   * Replays the customer's moves in date order with `edit` applied, then saves the new balance.
   * Rejects when a day would end below zero that didn't before.
   */
  private async moveCustomer(
    tx: Tx,
    customerId: string,
    companyId: string,
    edit: <T extends JarMove & { id?: string; date: Date }>(
      saved: T[],
    ) => (JarMove & { date: Date })[],
  ) {
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} AND "companyId" = ${companyId} FOR UPDATE`;
    const customer = await tx.customer.findFirst({
      where: { id: customerId, companyId },
      select: { name: true, jarsHeld: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const saved = await tx.jarEntry.findMany({
      where: { customerId },
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    const sum = (moves: JarMove[]) =>
      moves.reduce((total, m) => total + customerChange(m), 0);
    const opening = customer.jarsHeld - sum(saved); // jars from before tracking, usually 0
    // Array sort is stable: on the same day, new moves come after the saved ones
    const next = edit(saved).sort((a, b) => +a.date - +b.date);
    const held = opening + sum(next);

    const before = lowestBalance(opening, saved.map(customerChange));
    const after = lowestBalance(opening, next.map(customerChange));
    if (held < 0 || (after < 0 && after < before)) {
      throw new ConflictException({
        statusCode: 409,
        where: 'customer',
        message:
          held < 0
            ? `${customer.name} has only ${plural(customer.jarsHeld)}`
            : `${customer.name} did not have that many jars on that date`,
      });
    }
    await tx.customer.update({
      where: { id: customerId },
      data: { jarsHeld: held },
    });
  }

  private async assertDrivers(tx: Tx, rows: NewEntry[], companyId: string) {
    const ids = [...new Set(rows.flatMap((r) => r.driverId ?? []))];
    if (ids.length === 0) return;
    const found = await tx.user.count({
      where: { id: { in: ids }, ...driverWhere(companyId) },
    });
    if (found !== ids.length) {
      throw new BadRequestException(
        'Pick an active delivery boy of this company',
      );
    }
  }
}

/** Active delivery boys of the company. */
export const driverWhere = (companyId: string): Prisma.UserWhereInput => ({
  role: Role.DELIVERY_BOY,
  isActive: true,
  OR: [{ companyId }, { userCompanies: { some: { companyId } } }],
});

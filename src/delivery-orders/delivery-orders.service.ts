import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CustomerStatus,
  DeliveryOrderStatus,
  InvoiceType,
  Prisma,
  ProductStatus,
  Role,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import { PushService } from '../notifications/push.service';
import { saveOnce } from '../mobile/mobile-shared';
import type { CreateInvoiceDto } from '../billing/dto/billing.dto';
import { customerRates } from '../customers/customer-rates';
import type { JwtPayload } from '../common/decorators/current-user.decorator';
import {
  CreateDeliveryOrderDto,
  DeliveryOrderItemDto,
} from './dto/create-delivery-order.dto';
import { UpdateDeliveryOrderDto } from './dto/update-delivery-order.dto';
import {
  CancelDeliveryOrderDto,
  DeliverOrderDto,
  DeliveredLineDto,
  FailedDeliveryDto,
} from './dto/deliver-order.dto';
import { QueryDeliveryOrdersDto } from './dto/query-delivery-orders.dto';
import {
  onRoute,
  orderRoutes,
  routeSelect,
  usualRoutesSelect,
} from '../delivery-routes/order-routes';
import {
  dateToDay,
  dayToDate,
  nowTimeIST,
  shortDay,
  slotText,
  todayIST,
} from './delivery-time';

type Db = Prisma.TransactionClient | PrismaService;

// Product statuses that can be booked. The status flag can lag behind the numbers, so the real
// gate is the available-stock check (stock - reserved) when the order is saved.
const BOOKABLE = [ProductStatus.ACTIVE, ProductStatus.OUT_OF_STOCK];

// One shape for every read, so list / detail / mutations all return the same view.
const orderInclude = {
  customer: {
    select: {
      id: true,
      name: true,
      phone: true,
      city: true,
      landmark: true,
      routeStops: usualRoutesSelect,
    },
  },
  route: { select: routeSelect },
  assignedTo: { select: { id: true, firstName: true, lastName: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
  items: true,
  invoice: {
    select: {
      id: true,
      invoiceNumber: true,
      totalAmount: true,
      balanceDue: true,
      status: true,
    },
  },
} satisfies Prisma.DeliveryOrderInclude;

type OrderRow = Prisma.DeliveryOrderGetPayload<{
  include: typeof orderInclude;
}>;

/** A priced line, ready to store on the order. */
export interface PricedLine {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  quantity: number;
  unitPrice: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const fullName = (u: { firstName: string; lastName: string }) =>
  `${u.firstName} ${u.lastName}`.trim();
const formatOrderNo = (seq: number) => `ORD-${String(seq).padStart(4, '0')}`;
const isDeliveryBoy = (u: Pick<JwtPayload, 'role'>) =>
  u.role === Role.DELIVERY_BOY;
/** A new plan (day, slot or delivery boy) starts clean. */
export const NO_FAILED_ATTEMPT = {
  failedReason: null,
  failedAt: null,
  failedById: null,
};

/** DB row -> the JSON the frontend's `Order` type expects. */
export function toOrderView(o: OrderRow, now = new Date()) {
  const items = o.items.map((i) => ({
    productId: i.productId,
    name: i.productName,
    sku: i.sku,
    unit: i.unit,
    qty: i.quantity,
    unitPrice: i.unitPrice,
    lineTotal: round2(i.quantity * i.unitPrice),
  }));
  const day = dateToDay(o.deliveryDate);
  const today = todayIST(now);
  const pending = o.status === DeliveryOrderStatus.PENDING;
  const first = items[0];

  return {
    id: o.id,
    orderNo: o.orderNo,
    status: o.status,
    customerId: o.customerId,
    customer: {
      id: o.customer.id,
      name: o.customer.name,
      phone: o.customer.phone,
      area: o.customer.landmark || o.customer.city || '',
    },
    assignedTo: o.assignedTo
      ? { id: o.assignedTo.id, name: fullName(o.assignedTo) }
      : null,
    // Who took the order, and where. Only the app sends a request id.
    takenBy: { id: o.createdBy.id, name: fullName(o.createdBy) },
    source: o.clientRequestId ? ('APP' as const) : ('WEB' as const),
    routes: orderRoutes(o),
    deliveryDate: day,
    slot: slotText(o.slotFrom, o.slotTo),
    slotFrom: o.slotFrom,
    slotTo: o.slotTo,
    note: o.note,
    items,
    itemsSummary: first
      ? `${first.qty} × ${first.name}${items.length > 1 ? ` +${items.length - 1} more` : ''}`
      : '',
    estimatedTotal: round2(items.reduce((s, i) => s + i.lineTotal, 0)),
    // Server-side flags, so every client agrees on "overdue" / "late"
    isOverdue: pending && day < today,
    isLate:
      pending && day === today && !!o.slotTo && o.slotTo <= nowTimeIST(now),
    // The form adds these units back to "available" when this order is edited
    stockReserved: o.stockReserved,
    cancelReason: o.cancelReason,
    cancelledAt: o.cancelledAt,
    // The last try that did not work; the order is still waiting
    failedAttempt:
      pending && o.failedReason
        ? { reason: o.failedReason, at: o.failedAt }
        : null,
    deliveredAt: o.deliveredAt,
    bill: o.invoice
      ? {
          id: o.invoice.id,
          invoiceNo: o.invoice.invoiceNumber,
          amount: o.invoice.totalAmount,
          balanceDue: o.invoice.balanceDue,
          status: o.invoice.status,
        }
      : null,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

export type DeliveryOrderView = ReturnType<typeof toOrderView>;

@Injectable()
export class DeliveryOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly push: PushService,
  ) {}

  // ─── CREATE ──────────────────────────────────────────────────────────────
  async create(dto: CreateDeliveryOrderDto, companyId: string, userId: string) {
    this.assertSlot(dto.slotFrom ?? null, dto.slotTo ?? null);
    this.assertBookableDay(dto.deliveryDate);

    // A repeat from the app gets the first order back. Also retries when two people take the
    // same order number.
    return saveOnce(
      () => this.findBooked(dto.clientRequestId, companyId, userId),
      async () => {
        const saved = await this.prisma.$transaction(async (tx) => {
          await this.assertCustomer(tx, dto.customerId, companyId);
          if (dto.assignedToId) {
            await this.assertDeliveryBoy(tx, dto.assignedToId, companyId);
          }
          const lines = await this.priceLines(
            tx,
            companyId,
            dto.customerId,
            dto.items,
          );
          // Booking holds the units, so the next order (or the POS) can't sell them twice
          await this.reserveStock(tx, companyId, lines);
          const seq = await this.nextSeq(tx, companyId);

          const created = await tx.deliveryOrder.create({
            data: {
              seq,
              clientRequestId: dto.clientRequestId ?? null,
              stockReserved: true,
              orderNo: formatOrderNo(seq),
              companyId,
              createdById: userId,
              customerId: dto.customerId,
              assignedToId: dto.assignedToId ?? null,
              ...(await this.routeChoice(
                tx,
                dto.routeId,
                dto.customerId,
                companyId,
              )),
              deliveryDate: dayToDate(dto.deliveryDate),
              slotFrom: dto.slotFrom ?? null,
              slotTo: dto.slotTo ?? null,
              note: dto.note?.trim() || null,
              items: { create: lines.map((l) => ({ ...l, companyId })) },
            },
            include: orderInclude,
          });
          return toOrderView(created);
        });
        this.alertDeliveryBoy(saved, null);
        return saved;
      },
    );
  }

  /** The order already saved under the app's id, if any. */
  private async findBooked(
    clientRequestId: string | undefined,
    companyId: string,
    userId: string,
  ) {
    if (!clientRequestId) return null; // booked on the web
    const order = await this.prisma.deliveryOrder.findUnique({
      where: { companyId_clientRequestId: { companyId, clientRequestId } },
      include: orderInclude,
    });
    if (!order) return null;
    if (order.createdById !== userId) {
      throw new ConflictException('This order id is already used');
    }
    return toOrderView(order);
  }

  // ─── LIST ────────────────────────────────────────────────────────────────
  async findAll(
    query: QueryDeliveryOrdersDto,
    companyId: string,
    user: JwtPayload,
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    // `scope` = every filter except status, so the tab counts don't change when a tab is clicked
    const scope = this.buildWhere(query, companyId, user);
    const where: Prisma.DeliveryOrderWhereInput = query.status
      ? { AND: [scope, { status: query.status }] }
      : scope;

    const [total, rows, byStatus] = await Promise.all([
      this.prisma.deliveryOrder.count({ where }),
      this.prisma.deliveryOrder.findMany({
        where,
        include: orderInclude,
        // Work-list order: day, then PENDING first (enum order), then slot ("any time" last)
        orderBy: [
          { deliveryDate: 'asc' },
          { status: 'asc' },
          { slotFrom: { sort: 'asc', nulls: 'last' } },
          { seq: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.deliveryOrder.groupBy({
        by: ['status'],
        where: scope,
        _count: { _all: true },
      }),
    ]);

    const count = (s: DeliveryOrderStatus) =>
      byStatus.find((g) => g.status === s)?._count._all ?? 0;
    const now = new Date();

    return {
      data: rows.map((r) => toOrderView(r, now)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      counts: {
        all: byStatus.reduce((s, g) => s + g._count._all, 0),
        PENDING: count(DeliveryOrderStatus.PENDING),
        DELIVERED: count(DeliveryOrderStatus.DELIVERED),
        CANCELLED: count(DeliveryOrderStatus.CANCELLED),
      },
    };
  }

  // ─── STATS (the four cards) ──────────────────────────────────────────────
  async getStats(companyId: string, user: JwtPayload, now = new Date()) {
    const today = dayToDate(todayIST(now));
    const base: Prisma.DeliveryOrderWhereInput = {
      companyId,
      ...(isDeliveryBoy(user) ? { assignedToId: user.sub } : {}),
    };
    const pending = DeliveryOrderStatus.PENDING;

    const [byStatus, late, unassignedToday, overdue, unassignedOtherDays] =
      await Promise.all([
        this.prisma.deliveryOrder.groupBy({
          by: ['status'],
          where: { ...base, deliveryDate: today },
          _count: { _all: true },
        }),
        this.prisma.deliveryOrder.count({
          where: {
            ...base,
            status: pending,
            deliveryDate: today,
            slotTo: { lte: nowTimeIST(now) },
          },
        }),
        this.prisma.deliveryOrder.count({
          where: {
            ...base,
            status: pending,
            deliveryDate: today,
            assignedToId: null,
          },
        }),
        this.prisma.deliveryOrder.count({
          where: { ...base, status: pending, deliveryDate: { lt: today } },
        }),
        this.prisma.deliveryOrder.count({
          where: {
            ...base,
            status: pending,
            assignedToId: null,
            deliveryDate: { not: today },
          },
        }),
      ]);

    const count = (s: DeliveryOrderStatus) =>
      byStatus.find((g) => g.status === s)?._count._all ?? 0;

    return {
      date: todayIST(now),
      today: {
        total: byStatus.reduce((s, g) => s + g._count._all, 0),
        pending: count(DeliveryOrderStatus.PENDING),
        delivered: count(DeliveryOrderStatus.DELIVERED),
        cancelled: count(DeliveryOrderStatus.CANCELLED),
        late,
        unassigned: unassignedToday,
      },
      overdue,
      unassignedOtherDays,
    };
  }

  // ─── FORM OPTIONS (delivery boys + products at this customer's rates) ──────
  async getOptions(companyId: string, customerId?: string) {
    if (customerId)
      await this.assertCustomer(this.prisma, customerId, companyId);

    const [boys, products] = await Promise.all([
      this.prisma.user.findMany({
        where: this.deliveryBoyWhere(companyId),
        select: { id: true, firstName: true, lastName: true, phone: true },
        orderBy: { firstName: 'asc' },
      }),
      this.prisma.product.findMany({
        where: { companyId, isSellable: true, status: { in: BOOKABLE } },
        select: {
          id: true,
          name: true,
          sku: true,
          unit: true,
          basePrice: true,
          stock: true,
          reserved: true,
        },
        orderBy: { name: 'asc' },
      }),
    ]);

    const rates = customerId
      ? await customerRates(
          this.prisma,
          companyId,
          customerId,
          products.map((p) => p.id),
        )
      : new Map<string, number>();

    return {
      boys: boys.map((b) => ({ id: b.id, name: fullName(b), phone: b.phone })),
      products: products.map((p) => {
        const unitPrice = rates.get(p.id) ?? p.basePrice;
        return {
          id: p.id,
          name: p.name,
          sku: p.sku,
          unit: p.unit,
          basePrice: p.basePrice,
          unitPrice,
          isSpecialRate: unitPrice !== p.basePrice,
          stock: Math.max(0, p.stock - p.reserved), // what can actually be sold now
        };
      }),
    };
  }

  // ─── GET ONE ─────────────────────────────────────────────────────────────
  async findOne(id: string, companyId: string, user: JwtPayload) {
    const order = await this.prisma.deliveryOrder.findFirst({
      where: {
        id,
        companyId,
        // A delivery boy only sees his own orders; others look "not found", not "forbidden"
        ...(isDeliveryBoy(user) ? { assignedToId: user.sub } : {}),
      },
      include: orderInclude,
    });
    if (!order) throw new NotFoundException('Order not found');
    return toOrderView(order);
  }

  // ─── EDIT (pending only) ─────────────────────────────────────────────────
  // Rule: undefined = keep as is, null = clear (slot, delivery boy, note).
  async update(id: string, dto: UpdateDeliveryOrderDto, companyId: string) {
    let before: string | null = null;
    const saved = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockPending(tx, id, companyId);
      before = order.assignedToId;
      const data: Prisma.DeliveryOrderUncheckedUpdateInput = {};

      const customerId = dto.customerId ?? order.customerId;
      const customerChanged = customerId !== order.customerId;
      if (customerChanged) {
        await this.assertCustomer(tx, customerId, companyId);
        data.customerId = customerId;
      }

      // A new customer brings their own usual route, unless one was picked
      if (dto.routeId !== undefined || customerChanged) {
        Object.assign(
          data,
          await this.routeChoice(tx, dto.routeId, customerId, companyId),
        );
      }

      if (
        dto.deliveryDate &&
        dto.deliveryDate !== dateToDay(order.deliveryDate)
      ) {
        this.assertBookableDay(dto.deliveryDate); // rescheduling must move forward
        data.deliveryDate = dayToDate(dto.deliveryDate);
        Object.assign(data, NO_FAILED_ATTEMPT);
      }

      if (dto.slotFrom !== undefined || dto.slotTo !== undefined) {
        const from = dto.slotFrom === undefined ? order.slotFrom : dto.slotFrom;
        const to = dto.slotTo === undefined ? order.slotTo : dto.slotTo;
        this.assertSlot(from ?? null, to ?? null);
        data.slotFrom = from ?? null;
        data.slotTo = to ?? null;
        if (data.slotFrom !== order.slotFrom || data.slotTo !== order.slotTo)
          Object.assign(data, NO_FAILED_ATTEMPT);
      }

      if (dto.assignedToId !== undefined) {
        if (dto.assignedToId)
          await this.assertDeliveryBoy(tx, dto.assignedToId, companyId);
        data.assignedToId = dto.assignedToId || null;
        if (data.assignedToId !== order.assignedToId)
          Object.assign(data, NO_FAILED_ATTEMPT);
      }

      if (dto.note !== undefined) data.note = dto.note?.trim() || null;

      // New items, or a new customer (whose rates differ): re-price and replace the lines
      if (dto.items || customerChanged) {
        const wanted: DeliveryOrderItemDto[] =
          dto.items ??
          order.items.map((i) => ({
            productId: i.productId,
            quantity: i.quantity,
          }));
        const lines = await this.priceLines(tx, companyId, customerId, wanted);
        data.items = {
          deleteMany: {},
          create: lines.map((l) => ({ ...l, companyId })),
        };

        // New quantities: give back what the order held, then hold the new lines.
        // An old order that held nothing starts holding from this edit on.
        if (dto.items) {
          if (order.stockReserved)
            await this.releaseStock(tx, companyId, order.items);
          await this.reserveStock(tx, companyId, lines);
          data.stockReserved = true;
        }
      }

      const updated = await tx.deliveryOrder.update({
        where: { id: order.id },
        data,
        include: orderInclude,
      });
      return toOrderView(updated);
    });
    this.alertDeliveryBoy(saved, before);
    return saved;
  }

  // ─── ASSIGN / UN-ASSIGN ──────────────────────────────────────────────────
  async assign(id: string, assignedToId: string | null, companyId: string) {
    let before: string | null = null;
    const saved = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockPending(tx, id, companyId);
      before = order.assignedToId;
      if (assignedToId)
        await this.assertDeliveryBoy(tx, assignedToId, companyId);

      const updated = await tx.deliveryOrder.update({
        where: { id: order.id },
        data: {
          assignedToId: assignedToId || null,
          ...((assignedToId || null) !== order.assignedToId &&
            NO_FAILED_ATTEMPT),
        },
        include: orderInclude,
      });
      return toOrderView(updated);
    });
    this.alertDeliveryBoy(saved, before);
    return saved;
  }

  /** Tell the phone of a newly assigned delivery boy. Runs on its own: saving doesn't wait. */
  private alertDeliveryBoy(order: DeliveryOrderView, before: string | null) {
    const boyId = order.assignedTo?.id;
    if (!boyId || boyId === before) return;
    const items = order.items.map((i) => `${i.qty} × ${i.name}`).join(', ');
    void this.push.sendToUser(boyId, {
      title: `New order: ${order.customer.name}`,
      body: `${[shortDay(order.deliveryDate), order.slot]
        .filter(Boolean)
        .join(', ')} · ${items}`,
    });
  }

  // ─── CANCEL ──────────────────────────────────────────────────────────────
  async cancel(
    id: string,
    dto: CancelDeliveryOrderDto,
    companyId: string,
    userId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id, companyId);

      if (order.status === DeliveryOrderStatus.DELIVERED) {
        // Stock + balance already moved through the bill, so undo it there, not here
        throw new ConflictException(
          `Order ${order.orderNo} is already delivered${
            order.invoice ? ` and billed (${order.invoice.invoiceNumber})` : ''
          }. Cancel the bill in Billing instead.`,
        );
      }
      if (order.status === DeliveryOrderStatus.CANCELLED) {
        throw new ConflictException(
          `Order ${order.orderNo} is already cancelled`,
        );
      }

      if (order.stockReserved)
        await this.releaseStock(tx, companyId, order.items);

      const updated = await tx.deliveryOrder.update({
        where: { id: order.id },
        data: {
          stockReserved: false,
          status: DeliveryOrderStatus.CANCELLED,
          cancelReason: dto.reason.trim(),
          cancelledAt: new Date(),
          cancelledById: userId,
        },
        include: orderInclude,
      });
      return toOrderView(updated);
    });
  }

  // ─── DELETE ──────────────────────────────────────────────────────────────
  // For good. A billed order keeps its link to stock and money, so the bill goes first.
  async remove(id: string, companyId: string) {
    return this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrder(tx, id, companyId);
      if (order.invoice) {
        throw new ConflictException(
          `Order ${order.orderNo} is billed (${order.invoice.invoiceNumber}). Delete the bill in Billing first.`,
        );
      }
      if (order.stockReserved)
        await this.releaseStock(tx, companyId, order.items);
      await tx.deliveryOrder.delete({ where: { id: order.id } });
      return { id: order.id, orderNo: order.orderNo };
    });
  }

  // ─── COULD NOT DELIVER ───────────────────────────────────────────────────
  // The order stays pending and keeps its stock: the office decides what happens next.
  async markFailed(
    id: string,
    dto: FailedDeliveryDto,
    companyId: string,
    user: JwtPayload,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const order = await this.lockForDelivery(tx, id, companyId, user);
      const updated = await tx.deliveryOrder.update({
        where: { id: order.id },
        data: {
          failedReason: dto.reason,
          failedAt: new Date(),
          failedById: user.sub,
        },
        include: orderInclude,
      });
      return toOrderView(updated);
    });
  }

  // ─── DELIVER = bill it ───────────────────────────────────────────────────
  // One transaction: lock order -> make a normal invoice (stock out + customer balance + ledger)
  // -> mark DELIVERED. If any step fails, nothing changes.
  async deliver(
    id: string,
    dto: DeliverOrderDto,
    companyId: string,
    user: JwtPayload,
  ) {
    const { view, productIds } = await this.prisma.$transaction(
      async (tx) => {
        const order = await this.openForDelivery(tx, id, companyId, user);
        const lines = this.deliveredLines(order, dto.items);
        await this.assertStock(tx, companyId, lines);

        // Reuse Billing so delivery bills behave exactly like counter bills
        const invoiceDto: CreateInvoiceDto = {
          invoiceType: InvoiceType.SALE,
          customerId: order.customerId,
          gstEnabled: dto.gstEnabled ?? false,
          notes: `Delivery ${order.orderNo}`,
          items: lines.map((l) => ({
            productId: l.productId,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
          })),
        };
        const invoice = await this.billing.createInvoice(
          invoiceDto,
          companyId,
          user.sub,
          tx,
          'DEL',
        );

        const updated = await this.markDelivered(
          tx,
          order.id,
          invoice.id,
          user.sub,
        );
        return {
          view: toOrderView(updated),
          productIds: lines.map((l) => l.productId),
        };
      },
      { timeout: 15_000 },
    );

    // Low-stock alerts only after commit, like Billing does
    this.billing.notifyInvoiceStock(productIds, companyId);
    return view;
  }

  // ─── shared with mobile bills ────────────────────────────────────────────

  /** Lock a pending order that `user` may deliver. */
  private async lockForDelivery(
    tx: Prisma.TransactionClient,
    id: string,
    companyId: string,
    user: Pick<JwtPayload, 'sub' | 'role'>,
  ) {
    const order = await this.lockOrder(tx, id, companyId);
    if (isDeliveryBoy(user) && order.assignedToId !== user.sub) {
      throw new ForbiddenException(
        'This order is assigned to another delivery boy',
      );
    }
    if (order.status !== DeliveryOrderStatus.PENDING) {
      throw new ConflictException(
        `Order ${order.orderNo} is already ${order.status.toLowerCase()}`,
      );
    }
    return order;
  }

  /** Lock an order that `user` may deliver now, and free the stock it held. */
  async openForDelivery(
    tx: Prisma.TransactionClient,
    id: string,
    companyId: string,
    user: Pick<JwtPayload, 'sub' | 'role'>,
  ) {
    const order = await this.lockForDelivery(tx, id, companyId, user);
    // Release the hold first: the bill then takes the delivered units out of stock
    // (Billing only counts stock - reserved, so the held units must be free again).
    if (order.stockReserved)
      await this.releaseStock(tx, companyId, order.items);
    return order;
  }

  markDelivered(
    tx: Prisma.TransactionClient,
    orderId: string,
    invoiceId: string,
    userId: string,
  ) {
    return tx.deliveryOrder.update({
      where: { id: orderId },
      data: {
        stockReserved: false,
        status: DeliveryOrderStatus.DELIVERED,
        deliveredAt: new Date(),
        deliveredById: userId,
        invoiceId,
      },
      include: orderInclude,
    });
  }

  // ─── helpers ─────────────────────────────────────────────────────────────

  /** Row lock first, so two people can't deliver / cancel / edit the same order at once. */
  private async lockOrder(
    tx: Prisma.TransactionClient,
    id: string,
    companyId: string,
  ) {
    await tx.$queryRaw`SELECT id FROM delivery_orders WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
    const order = await tx.deliveryOrder.findFirst({
      where: { id, companyId },
      include: orderInclude,
    });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  private async lockPending(
    tx: Prisma.TransactionClient,
    id: string,
    companyId: string,
  ) {
    const order = await this.lockOrder(tx, id, companyId);
    if (order.status !== DeliveryOrderStatus.PENDING) {
      throw new ConflictException(
        `Order ${order.orderNo} is ${order.status.toLowerCase()} and can no longer be changed`,
      );
    }
    return order;
  }

  /** Filters shared by the list and its tab counts (everything except status). */
  private buildWhere(
    q: QueryDeliveryOrdersDto,
    companyId: string,
    user: JwtPayload,
  ): Prisma.DeliveryOrderWhereInput {
    if (q.dateFrom && q.dateTo && q.dateFrom > q.dateTo) {
      throw new BadRequestException('dateFrom must be on or before dateTo');
    }

    const and: Prisma.DeliveryOrderWhereInput[] = [{ companyId }];

    if (isDeliveryBoy(user))
      and.push({ assignedToId: user.sub }); // can't widen this
    else if (q.unassigned) and.push({ assignedToId: null });
    else if (q.assignedToId) and.push({ assignedToId: q.assignedToId });

    if (q.routeId) and.push(onRoute(q.routeId));

    if (q.dateFrom || q.dateTo) {
      and.push({
        deliveryDate: {
          ...(q.dateFrom ? { gte: dayToDate(q.dateFrom) } : {}),
          ...(q.dateTo ? { lte: dayToDate(q.dateTo) } : {}),
        },
      });
    }

    const search = q.search?.trim();
    if (search) {
      and.push({
        OR: [
          { orderNo: { contains: search, mode: 'insensitive' } },
          { customer: { name: { contains: search, mode: 'insensitive' } } },
          { customer: { phone: { contains: search } } },
        ],
      });
    }

    if (q.needsAction) {
      const today = dayToDate(todayIST());
      and.push({
        status: DeliveryOrderStatus.PENDING,
        OR: [
          { deliveryDate: { lt: today } }, // overdue
          { deliveryDate: today, slotTo: { lte: nowTimeIST() } }, // late
        ],
      });
    }

    return { AND: and };
  }

  /** Which quantities to bill: as ordered, or the delivery boy's corrections. */
  private deliveredLines(
    order: OrderRow,
    overrides?: DeliveredLineDto[],
  ): PricedLine[] {
    const qty = new Map(order.items.map((i) => [i.productId, i.quantity]));

    if (overrides?.length) {
      const seen = new Set<string>();
      for (const o of overrides) {
        if (!qty.has(o.productId)) {
          throw new BadRequestException(
            'A delivered item is not part of this order',
          );
        }
        if (seen.has(o.productId)) {
          throw new BadRequestException('Each product can be listed only once');
        }
        seen.add(o.productId);
        qty.set(o.productId, o.quantity);
      }
    }

    const lines = order.items
      .map((i) => ({
        productId: i.productId,
        productName: i.productName,
        sku: i.sku,
        unit: i.unit,
        quantity: qty.get(i.productId) ?? 0,
        unitPrice: i.unitPrice, // the booked rate, not today's
      }))
      .filter((l) => l.quantity > 0);

    if (!lines.length) {
      throw new BadRequestException(
        'Nothing was delivered. Cancel the order instead of billing zero items.',
      );
    }
    return lines;
  }

  /**
   * Hold stock for a pending order, like event orders do: `reserved` goes up now and `stock`
   * goes down only when the order is delivered and billed.
   */
  private async reserveStock(
    tx: Prisma.TransactionClient,
    companyId: string,
    lines: PricedLine[],
  ) {
    await this.assertStock(tx, companyId, lines); // friendly "need 6, have 1" message
    for (const l of lines) {
      // Checked again in SQL so two orders saved at once can't both take the last units
      const held = await tx.$executeRaw`
        UPDATE products
        SET reserved = reserved + ${l.quantity}, "updatedAt" = NOW()
        WHERE id = ${l.productId} AND "companyId" = ${companyId}
          AND stock - reserved >= ${l.quantity}`;
      if (!held) {
        throw new ConflictException(
          `Stock for "${l.productName}" just changed. Check the quantities and save again.`,
        );
      }
    }
  }

  /** Give back what a pending order held. Never below zero (a stock count may have lowered it). */
  private async releaseStock(
    tx: Prisma.TransactionClient,
    companyId: string,
    items: { productId: string; quantity: number }[],
  ) {
    for (const i of items) {
      await tx.$executeRaw`
        UPDATE products
        SET reserved = GREATEST(0, reserved - ${i.quantity}), "updatedAt" = NOW()
        WHERE id = ${i.productId} AND "companyId" = ${companyId}`;
    }
  }

  /** Friendly stock check before Billing (which would only say "not found or inactive"). */
  async assertStock(tx: Db, companyId: string, lines: PricedLine[]) {
    const products = await tx.product.findMany({
      where: { companyId, id: { in: lines.map((l) => l.productId) } },
      select: {
        id: true,
        name: true,
        stock: true,
        reserved: true,
        status: true,
      },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    const short = lines
      .map((l) => {
        const p = byId.get(l.productId);
        const available = p ? Math.max(0, p.stock - p.reserved) : 0;
        return { name: p?.name ?? l.productName, need: l.quantity, available };
      })
      .filter((x) => x.available < x.need);

    if (short.length) {
      throw new BadRequestException(
        `Not enough stock: ${short
          .map((s) => `${s.name} (need ${s.need}, have ${s.available})`)
          .join(', ')}`,
      );
    }

    const inactive = products.find(
      (p) =>
        p.status === ProductStatus.INACTIVE ||
        p.status === ProductStatus.ARCHIVED,
    );
    if (inactive) {
      throw new BadRequestException(`"${inactive.name}" is no longer sold`);
    }
  }

  /** Snapshot name/sku/unit and the customer's rate for each requested product. */
  async priceLines(
    db: Db,
    companyId: string,
    customerId: string | null, // null = walk-in, usual prices
    items: DeliveryOrderItemDto[],
  ): Promise<PricedLine[]> {
    const ids = items.map((i) => i.productId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException('Each product can be added only once');
    }

    const products = await db.product.findMany({
      where: {
        id: { in: ids },
        companyId,
        isSellable: true,
        status: { in: BOOKABLE },
      },
      select: { id: true, name: true, sku: true, unit: true, basePrice: true },
    });
    if (products.length !== ids.length) {
      throw new BadRequestException(
        'One or more products are not available for sale',
      );
    }

    const rates = customerId
      ? await customerRates(db, companyId, customerId, ids)
      : new Map<string, number>();
    const byId = new Map(products.map((p) => [p.id, p]));

    return items.map((i) => {
      const p = byId.get(i.productId)!;
      return {
        productId: p.id,
        productName: p.name,
        sku: p.sku,
        unit: p.unit,
        quantity: i.quantity,
        unitPrice: rates.get(p.id) ?? p.basePrice,
      };
    });
  }

  private async nextSeq(tx: Prisma.TransactionClient, companyId: string) {
    const agg = await tx.deliveryOrder.aggregate({
      where: { companyId },
      _max: { seq: true },
    });
    return (agg._max.seq ?? 0) + 1;
  }

  private async assertCustomer(db: Db, customerId: string, companyId: string) {
    const customer = await db.customer.findFirst({
      where: { id: customerId, companyId },
      select: { status: true },
    });
    if (!customer) throw new NotFoundException('Customer not found');
    if (customer.status === CustomerStatus.INACTIVE) {
      throw new BadRequestException('This customer is inactive');
    }
  }

  /** Saves a route only when it differs from the usual one, so other orders follow the customer. */
  private async routeChoice(
    db: Db,
    routeId: string | null | undefined,
    customerId: string,
    companyId: string,
  ) {
    const usual = { routeId: null, routePicked: false };
    if (routeId === undefined) return usual;

    const stop = await db.deliveryRouteStop.findFirst({
      where: { customerId },
      orderBy: usualRoutesSelect.orderBy,
      select: { routeId: true },
    });
    if ((routeId || null) === (stop?.routeId ?? null)) return usual;
    if (
      routeId &&
      !(await db.deliveryRoute.findFirst({ where: { id: routeId, companyId } }))
    ) {
      throw new BadRequestException(
        'This route no longer exists. Pick another.',
      );
    }
    return { routeId: routeId || null, routePicked: true };
  }

  private deliveryBoyWhere(companyId: string): Prisma.UserWhereInput {
    return {
      role: Role.DELIVERY_BOY,
      isActive: true,
      OR: [{ companyId }, { userCompanies: { some: { companyId } } }],
    };
  }

  async assertDeliveryBoy(db: Db, userId: string, companyId: string) {
    const boy = await db.user.findFirst({
      where: { id: userId, ...this.deliveryBoyWhere(companyId) },
      select: { id: true },
    });
    if (!boy) {
      throw new BadRequestException(
        'Pick an active delivery boy of this company',
      );
    }
  }

  /** Both times or neither, and the slot must end after it starts. */
  private assertSlot(from: string | null, to: string | null) {
    if (!from !== !to) {
      throw new BadRequestException(
        'Give both slot times, or neither for "any time"',
      );
    }
    if (from && to && from >= to) {
      throw new BadRequestException('Slot must end after it starts');
    }
  }

  /** A real calendar day, today or later (India time). */
  private assertBookableDay(day: string) {
    const d = dayToDate(day);
    if (Number.isNaN(d.getTime()) || dateToDay(d) !== day) {
      throw new BadRequestException('Please choose a valid delivery date');
    }
    if (day < todayIST()) {
      throw new BadRequestException('Delivery date cannot be in the past');
    }
  }
}

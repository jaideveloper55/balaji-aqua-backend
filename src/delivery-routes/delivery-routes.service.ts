import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CustomerStatus, DeliveryOrderStatus, Prisma } from '@prisma/client';
import {
  DeliveryOrdersService,
  NO_FAILED_ATTEMPT,
} from '../delivery-orders/delivery-orders.service';
import { dayToDate, todayIST } from '../delivery-orders/delivery-time';
import { PushService } from '../notifications/push.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateDeliveryRouteDto,
  UpdateDeliveryRouteDto,
} from './dto/delivery-route.dto';
import { onRoute, usualRoutesSelect } from './order-routes';

type Tx = Prisma.TransactionClient;

const customerSelect = {
  id: true,
  name: true,
  phone: true,
  city: true,
  landmark: true,
} satisfies Prisma.CustomerSelect;

const routeInclude = {
  assignedTo: {
    select: { id: true, firstName: true, lastName: true, isActive: true },
  },
  stops: {
    orderBy: { position: 'asc' },
    select: { customer: { select: customerSelect } },
  },
} satisfies Prisma.DeliveryRouteInclude;

type CustomerRow = Prisma.CustomerGetPayload<{ select: typeof customerSelect }>;
type RouteRow = Prisma.DeliveryRouteGetPayload<{
  include: typeof routeInclude;
}>;

const toStop = (c: CustomerRow) => ({
  id: c.id,
  name: c.name,
  phone: c.phone,
  area: c.landmark || c.city || '',
});

/** Nobody, once the delivery boy's account is switched off. */
const activeBoy = (r: RouteRow) =>
  r.assignedTo?.isActive ? r.assignedTo : null;

const toRouteView = (r: RouteRow) => {
  const boy = activeBoy(r);
  return {
    id: r.id,
    name: r.name,
    assignedTo: boy && {
      id: boy.id,
      name: `${boy.firstName} ${boy.lastName}`.trim(),
    },
    stops: r.stops.map((s) => toStop(s.customer)),
  };
};

const toStops = (customerIds: string[]) =>
  customerIds.map((customerId, i) => ({ customerId, position: i + 1 }));

@Injectable()
export class DeliveryRoutesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: DeliveryOrdersService,
    private readonly push: PushService,
  ) {}

  async findAll(companyId: string) {
    const routes = await this.prisma.deliveryRoute.findMany({
      where: { companyId },
      include: routeInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], // the usual route comes first
    });
    return routes.map(toRouteView);
  }

  async customers(companyId: string) {
    const customers = await this.prisma.customer.findMany({
      where: { companyId, status: { not: CustomerStatus.INACTIVE } },
      select: customerSelect,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return customers.map(toStop);
  }

  create(dto: CreateDeliveryRouteDto, companyId: string) {
    return this.save(async (tx) => {
      await this.check(tx, dto, companyId);
      const route = await tx.deliveryRoute.create({
        data: {
          name: dto.name,
          companyId,
          assignedToId: dto.assignedToId || null,
          stops: { create: toStops(dto.customerIds) },
        },
        include: routeInclude,
      });
      return { route, ordersMoved: await this.moveOrders(tx, route, null) };
    });
  }

  update(id: string, dto: UpdateDeliveryRouteDto, companyId: string) {
    return this.save(async (tx) => {
      // Lock the route, so two people saving it can't mix their stops
      await tx.$queryRaw`SELECT id FROM delivery_routes WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
      const before = await this.find(tx, id, companyId);
      await this.check(tx, dto, companyId, before);

      const route = await tx.deliveryRoute.update({
        where: { id },
        data: {
          name: dto.name,
          ...(dto.assignedToId !== undefined && {
            assignedToId: dto.assignedToId || null,
          }),
          ...(dto.customerIds && {
            stops: { deleteMany: {}, create: toStops(dto.customerIds) },
          }),
        },
        include: routeInclude,
      });
      // A new name or stop order must not touch who delivers
      const had = new Set(before.stops.map((s) => s.customerId));
      const changed =
        route.assignedToId !== before.assignedToId ||
        route.stops.some((s) => !had.has(s.customer.id));
      return {
        route,
        ordersMoved: changed
          ? await this.moveOrders(tx, route, before.assignedToId)
          : 0,
      };
    });
  }

  async remove(id: string, companyId: string) {
    await this.prisma.$transaction(async (tx) => {
      await this.find(tx, id, companyId);
      // Orders sent here by hand go back to their customer's usual route
      await tx.deliveryOrder.updateMany({
        where: { routeId: id },
        data: { routeId: null, routePicked: false },
      });
      await tx.deliveryRoute.delete({ where: { id } });
    });
    return { id };
  }

  /**
   * Gives the route's pending orders, from today on, to its delivery boy. Only orders with nobody
   * or with the route's previous boy move: one handed to someone else by hand stays with them.
   */
  private async moveOrders(
    tx: Tx,
    route: RouteRow,
    previousBoy: string | null,
  ) {
    const boy = activeBoy(route)?.id ?? null;
    const from = [null, previousBoy].filter((b) => b !== boy);
    if (from.length === 0) return 0; // Prisma would read an empty OR as "every order"
    const movable = {
      companyId: route.companyId,
      status: DeliveryOrderStatus.PENDING,
      deliveryDate: { gte: dayToDate(todayIST()) },
      OR: from.map((assignedToId) => ({ assignedToId })),
    } satisfies Prisma.DeliveryOrderWhereInput;

    const orders = await tx.deliveryOrder.findMany({
      where: { AND: [movable, onRoute(route.id)] },
      select: {
        id: true,
        routePicked: true,
        customer: {
          select: { routeStops: { ...usualRoutesSelect, take: 1 } },
        },
      },
    });
    // A customer on several routes: their orders belong to the first one
    const ids = orders
      .filter(
        (o) => o.routePicked || o.customer.routeStops[0]?.route.id === route.id,
      )
      .map((o) => o.id);

    // Checked again, in case an order was delivered or reassigned meanwhile
    const { count } = await tx.deliveryOrder.updateMany({
      where: { AND: [movable, { id: { in: ids } }] },
      data: { assignedToId: boy, ...NO_FAILED_ATTEMPT },
    });
    return count;
  }

  /** Runs a create or update, then tells the delivery boy about his new orders. */
  private async save(
    work: (tx: Tx) => Promise<{ route: RouteRow; ordersMoved: number }>,
  ) {
    try {
      const { route, ordersMoved } = await this.prisma.$transaction(work);
      if (route.assignedToId && ordersMoved > 0) {
        void this.push.sendToUser(route.assignedToId, {
          title: `Route: ${route.name}`,
          body: `${ordersMoved} ${ordersMoved === 1 ? 'order' : 'orders'} for you`,
        });
      }
      return { ...toRouteView(route), ordersMoved };
    } catch (e) {
      // Two people adding the same name at once: the unique index stops the second
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new ConflictException('Another route already has this name');
      throw e;
    }
  }

  private async find(tx: Tx, id: string, companyId: string) {
    const route = await tx.deliveryRoute.findFirst({
      where: { id, companyId },
      include: { stops: { select: { customerId: true } } },
    });
    if (!route) throw new NotFoundException('Route not found');
    return route;
  }

  private async check(
    tx: Tx,
    dto: UpdateDeliveryRouteDto,
    companyId: string,
    before?: { id: string },
  ) {
    if (dto.name) {
      const same = await tx.deliveryRoute.findFirst({
        where: {
          companyId,
          name: { equals: dto.name, mode: 'insensitive' },
          id: { not: before?.id },
        },
      });
      if (same)
        throw new ConflictException('Another route already has this name');
    }
    if (dto.assignedToId)
      await this.orders.assertDeliveryBoy(tx, dto.assignedToId, companyId);
    if (dto.customerIds) {
      const found = await tx.customer.count({
        where: { companyId, id: { in: dto.customerIds } },
      });
      if (found !== dto.customerIds.length)
        throw new BadRequestException(
          'Some customers no longer exist. Refresh the page and try again.',
        );
    }
  }
}

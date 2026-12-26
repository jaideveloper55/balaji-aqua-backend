import { Prisma } from '@prisma/client';

// Which route an order is on: the one picked for it, or else its customer's usual routes.

export const routeSelect = {
  id: true,
  name: true,
  stops: { select: { customerId: true }, orderBy: { position: 'asc' } },
} satisfies Prisma.DeliveryRouteSelect;

/** On a customer: their routes, oldest first. The first one is the usual route. */
export const usualRoutesSelect = {
  select: { route: { select: routeSelect } },
  orderBy: [{ route: { createdAt: 'asc' } }, { routeId: 'asc' }],
} satisfies Prisma.Customer$routeStopsArgs;

type RouteRow = Prisma.DeliveryRouteGetPayload<{ select: typeof routeSelect }>;

export function orderRoutes(o: {
  customerId: string;
  routePicked: boolean;
  route: RouteRow | null;
  customer: { routeStops: { route: RouteRow }[] };
}) {
  const picked = o.route ? [o.route] : [];
  const routes = o.routePicked
    ? picked
    : o.customer.routeStops.map((s) => s.route);

  return routes.map((r) => ({
    id: r.id,
    name: r.name,
    // 1 = visited first; 0 = the customer isn't a regular stop on this route
    stop: r.stops.findIndex((s) => s.customerId === o.customerId) + 1,
    stopCount: r.stops.length,
  }));
}

/** Orders on a route, for filters. */
export const onRoute = (routeId: string): Prisma.DeliveryOrderWhereInput => ({
  OR: [
    { routePicked: true, routeId },
    { routePicked: false, customer: { routeStops: { some: { routeId } } } },
  ],
});

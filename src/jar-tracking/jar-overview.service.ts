import { Injectable, NotFoundException } from '@nestjs/common';
import { CustomerStatus } from '@prisma/client';
import { addDays } from '../dashboard/sales-trend-buckets';
import {
  dateToDay,
  dayToDate,
  todayIST,
} from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { driverWhere } from './jar-entries.service';
import { jarStatus } from './jar-math';
import { jarTotals } from './jar-totals';

const TREND_DAYS = 14;
const DAY_MS = 86_400_000;

interface ActivityRow {
  customerId: string;
  givenOn: Date | null;
  givenCount: number | null;
  collectedOn: Date | null;
  collectedCount: number | null;
  waitingSince: Date | null;
}

const lastMove = (date: Date | null, count: number | null) =>
  date && count ? { date: dateToDay(date), count } : null;

@Injectable()
export class JarOverviewService {
  constructor(private readonly prisma: PrismaService) {}

  /** Stat cards, 14-day chart and driver summary. */
  async getOverview(companyId: string) {
    const from = addDays(todayIST(), 1 - TREND_DAYS);
    const where = { companyId, date: { gte: dayToDate(from) } };
    const moved = { given: true, collected: true } as const;

    const [totals, byDay, byDriver, drivers] = await Promise.all([
      jarTotals(this.prisma, companyId),
      this.prisma.jarEntry.groupBy({ by: ['date'], where, _sum: moved }),
      this.prisma.jarEntry.groupBy({
        by: ['driverId'],
        where: { ...where, driverId: { not: null } },
        _sum: moved,
        _count: true,
      }),
      this.prisma.user.findMany({
        where: driverWhere(companyId),
        select: { id: true, firstName: true, lastName: true },
        orderBy: { firstName: 'asc' },
      }),
    ]);

    const dayMap = new Map(byDay.map((d) => [dateToDay(d.date), d._sum]));
    const driverMap = new Map(byDriver.map((d) => [d.driverId, d]));
    return {
      totals,
      // Days without a visit are sent as 0, so the chart has no gaps
      daily: Array.from({ length: TREND_DAYS }, (_, i) => {
        const date = addDays(from, i);
        const sum = dayMap.get(date);
        return {
          date,
          given: sum?.given ?? 0,
          collected: sum?.collected ?? 0,
        };
      }),
      drivers: drivers.map((d) => {
        const row = driverMap.get(d.id);
        return {
          id: d.id,
          name: `${d.firstName} ${d.lastName}`.trim(),
          visits: row?._count ?? 0,
          given: row?._sum.given ?? 0,
          collected: row?._sum.collected ?? 0,
        };
      }),
    };
  }

  /** Every customer who can get jars, plus inactive ones who still hold some. */
  async getCustomers(companyId: string) {
    const [customers, activity] = await Promise.all([
      this.prisma.customer.findMany({
        where: {
          companyId,
          OR: [
            { status: { not: CustomerStatus.INACTIVE } },
            { jarsHeld: { gt: 0 } },
          ],
        },
        select: {
          id: true,
          name: true,
          phone: true,
          city: true,
          landmark: true,
          jarsHeld: true,
          jarLimit: true,
        },
        orderBy: { name: 'asc' },
      }),
      this.getActivity(companyId),
    ]);
    const activityById = new Map(activity.map((a) => [a.customerId, a]));
    const today = dayToDate(todayIST()).getTime();

    return customers.map((c) => {
      const a = activityById.get(c.id);
      const since = a?.waitingSince ?? a?.givenOn;
      const daysWaiting =
        c.jarsHeld > 0 && since
          ? Math.round((today - since.getTime()) / DAY_MS)
          : null;
      return {
        id: c.id,
        name: c.name,
        phone: c.phone,
        area: c.landmark || c.city || '',
        jarLimit: c.jarLimit,
        held: c.jarsHeld,
        status: jarStatus(c.jarsHeld, c.jarLimit, daysWaiting),
        daysWaiting,
        lastGiven: lastMove(a?.givenOn ?? null, a?.givenCount ?? null),
        lastCollected: lastMove(
          a?.collectedOn ?? null,
          a?.collectedCount ?? null,
        ),
      };
    });
  }

  async setLimit(id: string, jarLimit: number | null, companyId: string) {
    const { count } = await this.prisma.customer.updateMany({
      where: { id, companyId },
      data: { jarLimit },
    });
    if (count === 0) throw new NotFoundException('Customer not found');
    return { id, jarLimit };
  }

  /**
   * Last visit per customer, and `waitingSince`: the last pickup that left jars behind,
   * or the day they went from none to some, whichever is later.
   */
  private getActivity(companyId: string) {
    return this.prisma.$queryRaw<ActivityRow[]>`
      WITH moves AS (
        SELECT *, CASE WHEN type = 'VISIT' THEN given - collected ELSE -quantity END AS change
        FROM jar_entries
        WHERE "companyId" = ${companyId} AND "customerId" IS NOT NULL
      ), balances AS (
        SELECT *, SUM(change) OVER (
          PARTITION BY "customerId" ORDER BY date, "createdAt", id
        ) AS after
        FROM moves
      )
      SELECT "customerId",
        MAX(date) FILTER (WHERE given > 0) AS "givenOn",
        (ARRAY_AGG(given ORDER BY date DESC, "createdAt" DESC) FILTER (WHERE given > 0))[1] AS "givenCount",
        MAX(date) FILTER (WHERE collected > 0) AS "collectedOn",
        (ARRAY_AGG(collected ORDER BY date DESC, "createdAt" DESC) FILTER (WHERE collected > 0))[1] AS "collectedCount",
        MAX(date) FILTER (WHERE after > 0 AND (collected > 0 OR after - change <= 0)) AS "waitingSince"
      FROM balances GROUP BY "customerId"`;
  }
}

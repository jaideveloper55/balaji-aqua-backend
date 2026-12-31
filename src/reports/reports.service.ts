import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveBillingDateRange } from '../billing/billing-date-range';
import { addDays, daysBetween } from '../dashboard/sales-trend-buckets';
import { PrismaService } from '../prisma/prisma.service';
import type {
  BusinessReport,
  BusinessReportQueryDto,
  Compared,
  DeliveryReportStatus,
} from './dto/business-report.dto';

const MAX_DAYS = 400;
const TOP_CUSTOMERS = 20;

const round = (n: number) => Math.round(n * 100) / 100;
const total = <T>(rows: T[], pick: (row: T) => number) =>
  round(rows.reduce((sum, row) => sum + pick(row), 0));

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Everything on the Reports page, from saved records:
   * - revenue is bills by bill date, cancelled ones left out, before GST
   *   (GST is the government's money, not income);
   * - expenses are APPROVED and PAID ones in full, petty cash spent, and
   *   salaries on the day they were paid.
   * Income, GST and product figures all start from the same bills. Old bills
   * saved without items are in the revenue, but in no product.
   */
  async getBusinessReport(
    companyId: string,
    query: BusinessReportQueryDto,
  ): Promise<BusinessReport> {
    const range = resolveBillingDateRange(query);
    const { from, to } = range;
    const days = daysBetween(from, to);
    if (days > MAX_DAYS) {
      throw new BadRequestException(
        `Please choose at most ${MAX_DAYS} days for a report.`,
      );
    }
    const prevFrom = addDays(from, -days);
    const prevStart = resolveBillingDateRange({ date: prevFrom }).start;

    // Columns are UTC timestamps without a zone; compare and group them as
    // India business days, whatever timezone the server runs in.
    const start = Prisma.sql`(${range.start.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
    const inBoth = (column: Prisma.Sql) => Prisma.sql`
      ${column} >= (${prevStart.toISOString()}::timestamptz AT TIME ZONE 'UTC')
      AND ${column} <= (${range.end.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
    const indiaDay = (column: Prisma.Sql) =>
      Prisma.sql`to_char((${column} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;

    // Bills of this period and the one before it.
    const bills = Prisma.sql`
      SELECT i.*, i."invoiceDate" >= ${start} AS "isCurrent",
             i."cgst" + i."sgst" + i."igst" AS tax,
             i."totalAmount" - i."cgst" - i."sgst" - i."igst" AS net
      FROM "invoices" i
      WHERE i."companyId" = ${companyId}
        AND i."status" <> 'CANCELLED'
        AND ${inBoth(Prisma.sql`i."invoiceDate"`)}`;

    const [
      billDays,
      expenseDays,
      [customers],
      products,
      topCustomers,
      deliveries,
      income,
      gst,
    ] = await Promise.all([
      this.prisma.$queryRaw<{ day: string; revenue: number; bills: number }[]>`
        WITH b AS (${bills})
        SELECT ${indiaDay(Prisma.sql`b."invoiceDate"`)} AS day,
               SUM(b.net)::float8 AS revenue, COUNT(*)::int AS bills
        FROM b GROUP BY 1`,

      this.prisma.$queryRaw<
        { day: string; category: string; amount: number }[]
      >`
        SELECT day, category, SUM(amount)::float8 AS amount
        FROM (
          SELECT ${indiaDay(Prisma.sql`e."date"`)} AS day,
                 e."categoryName" AS category, e."amount"
          FROM "expenses" e
          WHERE e."companyId" = ${companyId}
            AND e."status" IN ('APPROVED', 'PAID')
            AND ${inBoth(Prisma.sql`e."date"`)}
          UNION ALL
          -- Cash put into the box is not spent yet, so OUT only
          SELECT ${indiaDay(Prisma.sql`t."txnDate"`)}, 'Petty cash', t."amount"
          FROM "petty_cash_transactions" t
          WHERE t."companyId" = ${companyId}
            AND t."direction" = 'OUT'
            AND ${inBoth(Prisma.sql`t."txnDate"`)}
          UNION ALL
          -- An advance is pay given early: it counts when a salary returns it
          SELECT to_char(s."paidOn", 'YYYY-MM-DD'), 'Salary',
                 s."amount" + COALESCE((
                   SELECT SUM(c."amount") FROM "salary_advance_cuts" c
                   WHERE c."paymentId" = s."id"), 0)
          FROM "salary_payments" s
          WHERE s."companyId" = ${companyId}
            AND s."paidOn" BETWEEN ${prevFrom}::date AND ${to}::date
        ) spent
        GROUP BY 1, 2`,

      this.prisma.$queryRaw<Compared[]>`
        WITH b AS (${bills})
        SELECT COUNT(DISTINCT b."customerId") FILTER (WHERE b."isCurrent")::int AS current,
               COUNT(DISTINCT b."customerId") FILTER (WHERE NOT b."isCurrent")::int AS prev
        FROM b`,

      // Event discounts sit on the bill, not on its lines, so each line gets
      // its share of the bill's net amount.
      this.prisma.$queryRaw<BusinessReport['products']>`
        WITH b AS (${bills}),
        lines AS (
          SELECT it."productId", it."quantity", b."isCurrent",
                 b.net * COALESCE(
                   (it."lineTotal" - it."taxAmount")
                   / NULLIF(SUM(it."lineTotal" - it."taxAmount") OVER (PARTITION BY b."id"), 0),
                   0) AS net
          FROM b JOIN "invoice_items" it ON it."invoiceId" = b."id"
        )
        SELECT p."id", p."name" AS product, c."name" AS category,
               COALESCE(SUM(l."quantity") FILTER (WHERE l."isCurrent"), 0)::int AS "unitsSold",
               COALESCE(SUM(l.net) FILTER (WHERE l."isCurrent"), 0)::float8 AS revenue,
               COALESCE(SUM(l.net) FILTER (WHERE NOT l."isCurrent"), 0)::float8 AS "prevRevenue"
        FROM lines l
        JOIN "products" p ON p."id" = l."productId"
        JOIN "categories" c ON c."id" = p."categoryId"
        GROUP BY p."id", p."name", c."name"
        HAVING COUNT(*) FILTER (WHERE l."isCurrent") > 0
        ORDER BY revenue DESC, p."name"`,

      this.prisma.$queryRaw<BusinessReport['topCustomers']>`
        WITH b AS (${bills})
        SELECT c."id", c."name", c."type"::text AS type,
               COUNT(*)::int AS orders, SUM(b.net)::float8 AS revenue,
               GREATEST(c."outstandingBalance", 0)::float8 AS outstanding,
               MAX(${indiaDay(Prisma.sql`b."invoiceDate"`)}) AS "lastOrder"
        FROM b JOIN "customers" c ON c."id" = b."customerId"
        WHERE b."isCurrent"
        GROUP BY c."id"
        ORDER BY revenue DESC, c."name"
        LIMIT ${TOP_CUSTOMERS}`,

      this.prisma.$queryRaw<({ status: DeliveryReportStatus } & Compared)[]>`
        SELECT CASE WHEN o."status" = 'PENDING' AND o."failedReason" IS NOT NULL
                    THEN 'FAILED' ELSE o."status"::text END AS status,
               COUNT(*) FILTER (WHERE o."deliveryDate" >= ${from}::date)::int AS current,
               COUNT(*) FILTER (WHERE o."deliveryDate" < ${from}::date)::int AS prev
        FROM "delivery_orders" o
        WHERE o."companyId" = ${companyId}
          AND o."deliveryDate" BETWEEN ${prevFrom}::date AND ${to}::date
        GROUP BY 1`,

      this.prisma.$queryRaw<{ category: string; amount: number }[]>`
        WITH b AS (${bills})
        SELECT CASE WHEN b."eventOrderId" IS NOT NULL THEN 'Event orders'
                    WHEN d."id" IS NOT NULL THEN 'Delivery bills'
                    ELSE 'Counter bills' END AS category,
               SUM(b.net)::float8 AS amount
        FROM b LEFT JOIN "delivery_orders" d ON d."invoiceId" = b."id"
        WHERE b."isCurrent"
        GROUP BY 1 ORDER BY 2 DESC`,

      this.prisma.$queryRaw<
        {
          rate: number;
          registered: boolean;
          bills: number;
          taxable: number;
          cgst: number;
          sgst: number;
          igst: number;
          tax: number;
        }[]
      >`
        WITH b AS (${bills})
        SELECT CASE WHEN b.tax > 0 THEN b."gstRate" ELSE 0 END::float8 AS rate,
               COALESCE(TRIM(c."gstNumber"), '') <> '' AS registered,
               COUNT(*)::int AS bills, SUM(b.net)::float8 AS taxable,
               SUM(b."cgst")::float8 AS cgst, SUM(b."sgst")::float8 AS sgst,
               SUM(b."igst")::float8 AS igst, SUM(b.tax)::float8 AS tax
        FROM b LEFT JOIN "customers" c ON c."id" = b."customerId"
        WHERE b."isCurrent"
        GROUP BY 1, 2`,
    ]);

    // ─── Day by day: this period, then totals for both ───
    const billsByDay = new Map(billDays.map((r) => [r.day, r]));
    const costByDay = new Map<string, number>();
    const costByCategory = new Map<string, number>();
    for (const { day, category, amount } of expenseDays) {
      costByDay.set(day, (costByDay.get(day) ?? 0) + amount);
      if (day >= from) {
        costByCategory.set(
          category,
          (costByCategory.get(category) ?? 0) + amount,
        );
      }
    }
    const daily = (first: string) =>
      Array.from({ length: days }, (_, i) => {
        const date = addDays(first, i);
        const revenue = round(billsByDay.get(date)?.revenue ?? 0);
        const cost = round(costByDay.get(date) ?? 0);
        return {
          date,
          revenue,
          orders: billsByDay.get(date)?.bills ?? 0,
          cost,
          profit: round(revenue - cost),
        };
      });
    const trend = daily(from);
    const before = daily(prevFrom);
    const compare = (key: 'revenue' | 'orders' | 'profit'): Compared => ({
      current: total(trend, (d) => d[key]),
      prev: total(before, (d) => d[key]),
    });

    const delivery = (status: DeliveryReportStatus) =>
      deliveries.find((d) => d.status === status) ?? { current: 0, prev: 0 };
    const delivered = delivery('DELIVERED');

    // ─── GST: one row per rate, and GST bills by type of buyer ───
    const rates = [...new Set(gst.map((r) => r.rate))]
      .sort((a, b) => b - a)
      .map((rate) => {
        const rows = gst.filter((r) => r.rate === rate);
        return {
          rate,
          bills: total(rows, (r) => r.bills),
          taxable: total(rows, (r) => r.taxable),
          cgst: total(rows, (r) => r.cgst),
          sgst: total(rows, (r) => r.sgst),
          igst: total(rows, (r) => r.igst),
          tax: total(rows, (r) => r.tax),
        };
      });
    const buyers = (registered: boolean) => {
      const rows = gst.filter((r) => r.rate > 0 && r.registered === registered);
      return {
        bills: total(rows, (r) => r.bills),
        taxable: total(rows, (r) => r.taxable),
        tax: total(rows, (r) => r.tax),
      };
    };

    return {
      period: { from, to, days },
      kpis: {
        revenue: compare('revenue'),
        profit: compare('profit'),
        bills: compare('orders'),
        customers,
        deliveries: { current: delivered.current, prev: delivered.prev },
      },
      trend,
      products: products.map((p) => ({
        ...p,
        revenue: round(p.revenue),
        prevRevenue: round(p.prevRevenue),
      })),
      topCustomers: topCustomers.map((c) => ({
        ...c,
        revenue: round(c.revenue),
        outstanding: round(c.outstanding),
      })),
      delivery: (['DELIVERED', 'PENDING', 'FAILED', 'CANCELLED'] as const).map(
        (status) => ({ status, count: delivery(status).current }),
      ),
      income: income.map((r) => ({ ...r, amount: round(r.amount) })),
      expense: [...costByCategory]
        .map(([category, amount]) => ({ category, amount: round(amount) }))
        .sort((a, b) => b.amount - a.amount),
      gst: {
        rates,
        registered: buyers(true),
        unregistered: buyers(false),
      },
    };
  }
}

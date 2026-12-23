import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  DashboardSummaryDto,
  PaymentModeSliceDto,
  DueCustomerDto,
  StockRowDto,
} from './dto/dashboard-summary.dto';
import { SalesTrendDto, SalesTrendQueryDto } from './dto/sales-trend.dto';
import {
  formatBillingDate,
  resolveBillingDateRange,
} from '../billing/billing-date-range';
import {
  addDays,
  buildTrendBuckets,
  daysBetween,
  defaultGroupBy,
} from './sales-trend-buckets';

/** A trend this long is ~13 monthly points; longer asks are refused. */
const MAX_TREND_DAYS = 400;

interface AsOfBalance {
  balance: number;
  oldestInvoiceDate: Date | null;
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  // Every customer's outstanding balance AS OF a date: today's saved balance
  // with everything dated after the cutoff undone. Starting from the saved
  // balance is what brings in opening dues, which have no invoice.
  // This single map feeds the KPI card, the risk donut, AND the
  // "Customers with Dues" list below, so none of them can disagree.
  private async getAsOfBalances(
    companyId: string,
    asOfDate: Date,
  ): Promise<Map<string, AsOfBalance>> {
    const invoiceWhere = {
      companyId,
      customerId: { not: null },
      status: { not: 'CANCELLED' as const },
    };
    const upTo = { lte: asOfDate };
    const after = { gt: asOfDate };
    const [customers, invoicesUpTo, invoicesAfter, paidUpTo, paidAfter] =
      await Promise.all([
        this.prisma.customer.findMany({
          where: { companyId },
          select: { id: true, outstandingBalance: true, createdAt: true },
        }),
        this.prisma.invoice.groupBy({
          by: ['customerId'],
          where: { ...invoiceWhere, invoiceDate: upTo },
          _sum: { totalAmount: true },
          _min: { invoiceDate: true },
        }),
        this.prisma.invoice.groupBy({
          by: ['customerId'],
          where: { ...invoiceWhere, invoiceDate: after },
          _sum: { totalAmount: true },
        }),
        this.prisma.payment.groupBy({
          by: ['customerId'],
          where: { companyId, paymentDate: upTo },
          _sum: { amount: true },
        }),
        this.prisma.payment.groupBy({
          by: ['customerId'],
          where: { companyId, paymentDate: after },
          _sum: { amount: true },
        }),
      ]);

    const billed = (rows: typeof invoicesAfter) =>
      new Map(rows.map((r) => [r.customerId, r._sum.totalAmount ?? 0]));
    const paid = (rows: typeof paidAfter) =>
      new Map(rows.map((r) => [r.customerId, r._sum.amount ?? 0]));
    const billedUpTo = billed(invoicesUpTo);
    const billedAfter = billed(invoicesAfter);
    const paidUpToMap = paid(paidUpTo);
    const paidAfterMap = paid(paidAfter);
    const oldest = new Map(
      invoicesUpTo.map((r) => [r.customerId, r._min.invoiceDate]),
    );

    return new Map(
      customers.map((c) => [
        c.id,
        {
          balance:
            c.createdAt <= asOfDate
              ? c.outstandingBalance -
                (billedAfter.get(c.id) ?? 0) +
                (paidAfterMap.get(c.id) ?? 0)
              : // Added after the cutoff: only back-dated bills count, the
                // opening dues did not exist yet.
                (billedUpTo.get(c.id) ?? 0) - (paidUpToMap.get(c.id) ?? 0),
          oldestInvoiceDate: oldest.get(c.id) ?? null,
        },
      ]),
    );
  }

  async getSummary(
    companyId: string,
    dateFrom?: string,
    dateTo?: string,
  ): Promise<DashboardSummaryDto> {
    const now = new Date();
    const isCustomRange = !!(dateFrom || dateTo);

    // Business days run midnight to midnight India time, the same as the
    // billing reports — whatever timezone the API server itself runs in.
    const today = resolveBillingDateRange({}, now);
    const range = isCustomRange
      ? resolveBillingDateRange({ dateFrom, dateTo }, now)
      : null;
    const periodStart = range ? range.start : today.start;
    const periodEnd = range ? range.end : now;
    const startOfMonth = resolveBillingDateRange(
      { date: `${formatBillingDate(now).slice(0, 7)}-01` },
      now,
    ).start;

    const [
      todayPayments,
      paymentModeGroups,
      totalCustomersAsOf,
      newCustomersThisMonth,
      totalProducts,
      lowStockCount,
      outOfStockCount,
      todayInvoiceAgg,
      stockProducts,
      asOfBalances,
    ] = await Promise.all([
      // 1) Collection within the period
      this.prisma.payment.aggregate({
        where: { companyId, paymentDate: { gte: periodStart, lte: periodEnd } },
        _sum: { amount: true },
        _count: true,
      }),
      // 2) Same period, grouped by payment mode
      this.prisma.payment.groupBy({
        by: ['paymentMode'],
        where: { companyId, paymentDate: { gte: periodStart, lte: periodEnd } },
        _sum: { amount: true },
      }),
      // 3) Total Customers — genuinely date-accurate now: counts customers
      // who existed by the END of the selected period (createdAt is
      // immutable, so this is a real historical count, not a live total).
      this.prisma.customer.count({
        where: { companyId, createdAt: { lte: periodEnd } },
      }),
      // 4) New customers this CALENDAR month — intentionally NOT
      // period-scoped, same as before: this always means the real current
      // month regardless of what range is picked.
      this.prisma.customer.count({
        where: { companyId, createdAt: { gte: startOfMonth } },
      }),
      // 5–7) STILL CURRENT — no stock-movement replay exists yet, so these
      // three can't be honestly reconstructed for a past date. Flagging
      // clearly rather than faking a date-scoped number.
      this.prisma.product.count({
        where: { companyId, status: { not: 'ARCHIVED' } },
      }),
      this.prisma.$queryRaw<{ count: number }[]>`
        SELECT COUNT(*)::int AS count
        FROM "products"
        WHERE "companyId" = ${companyId}
          AND "stock" <= "minStock"
          AND "status" <> 'ARCHIVED'
      `,
      this.prisma.product.count({
        where: { companyId, stock: { lte: 0 }, status: { not: 'ARCHIVED' } },
      }),
      // 8) Billed within the period (cancelled invoices excluded, as in
      // the billing reports)
      this.prisma.invoice.aggregate({
        where: {
          companyId,
          invoiceDate: { gte: periodStart, lte: periodEnd },
          status: { not: 'CANCELLED' },
        },
        _sum: { totalAmount: true },
        _count: true,
      }),
      // 9) Stock rows (lowest first) — still current, same reason as above.
      this.prisma.product.findMany({
        where: { companyId, status: { not: 'ARCHIVED' } },
        orderBy: { stock: 'asc' },
        take: 6,
        select: {
          id: true,
          sku: true,
          name: true,
          stock: true,
          minStock: true,
          unit: true,
        },
      }),
      // 10) Every customer's balance AS OF periodEnd — the one map that
      // now drives Total Outstanding, Customers with Dues, the risk
      // donut, AND the due-customers list, all consistently.
      this.getAsOfBalances(companyId, periodEnd),
    ]);

    // ---- Derive outstanding totals + risk buckets from the SAME map ----
    let totalOutstandingAsOf = 0;
    let customersWithDuesAsOf = 0;
    const buckets = { highRisk: 0, medium: 0, recent: 0 };
    const owingCustomerIds: string[] = [];

    for (const [customerId, info] of asOfBalances) {
      if (info.balance <= 0.01) continue;
      totalOutstandingAsOf += info.balance;
      customersWithDuesAsOf++;
      owingCustomerIds.push(customerId);

      const overdueDays = info.oldestInvoiceDate
        ? Math.floor(
            (periodEnd.getTime() - info.oldestInvoiceDate.getTime()) /
              86_400_000,
          )
        : 0;
      if (overdueDays > 15) buckets.highRisk += info.balance;
      else if (overdueDays >= 7) buckets.medium += info.balance;
      else buckets.recent += info.balance;
    }

    // Top 5 by as-of balance, for the "Customers with Dues" panel
    const topOwingIds = owingCustomerIds
      .sort(
        (a, b) => asOfBalances.get(b)!.balance - asOfBalances.get(a)!.balance,
      )
      .slice(0, 5);

    const topCustomerRecords = topOwingIds.length
      ? await this.prisma.customer.findMany({
          where: { id: { in: topOwingIds }, companyId },
          select: {
            id: true,
            customerCode: true,
            name: true,
            phone: true,
            type: true,
          },
        })
      : [];

    const dueCustomers: DueCustomerDto[] = topOwingIds.map((id) => {
      const c = topCustomerRecords.find((r) => r.id === id)!;
      const info = asOfBalances.get(id)!;
      const overdueDays = info.oldestInvoiceDate
        ? Math.max(
            0,
            Math.floor(
              (periodEnd.getTime() - info.oldestInvoiceDate.getTime()) /
                86_400_000,
            ),
          )
        : 0;
      return {
        id: c.id,
        name: c.name,
        customerCode: c.customerCode,
        type: c.type,
        phone: c.phone,
        outstandingBalance: info.balance,
        overdueDays,
      };
    });

    // ---- Shape into the DTO ----
    const paymentMode: PaymentModeSliceDto[] = paymentModeGroups.map((g) => ({
      name: g.paymentMode,
      value: g._sum.amount ?? 0,
    }));

    const stockRows: StockRowDto[] = stockProducts.map((p) => ({
      id: p.id,
      sku: p.sku,
      name: p.name,
      stock: p.stock,
      minStock: p.minStock,
      unit: p.unit,
    }));

    return {
      kpis: {
        totalCustomers: totalCustomersAsOf,
        newThisMonth: newCustomersThisMonth,
        totalOutstanding: totalOutstandingAsOf,
        customersWithDues: customersWithDuesAsOf,
        todayCollection: todayPayments._sum.amount ?? 0,
        todayInvoices: todayInvoiceAgg._count,
        totalBilled: todayInvoiceAgg._sum.totalAmount ?? 0,
        totalProducts,
        lowStockCount: Number(lowStockCount[0]?.count ?? 0),
        outOfStockCount,
      },
      period: {
        from: range ? range.from : today.from,
        to: range ? range.to : today.to,
        isCustomRange,
      },
      paymentMode,
      buckets,
      dueCustomers,
      stockRows,
    };
  }

  // Billed vs collected per day / week / month for the dashboard chart.
  // Two grouped queries (one per table) regardless of range length, instead
  // of one full summary per point.
  async getSalesTrend(
    companyId: string,
    query: SalesTrendQueryDto,
  ): Promise<SalesTrendDto> {
    const range = resolveBillingDateRange({
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
    });
    if (daysBetween(range.from, range.to) > MAX_TREND_DAYS) {
      throw new BadRequestException(
        `Please choose a range of at most ${MAX_TREND_DAYS} days for the sales chart.`,
      );
    }
    const groupBy = query.groupBy ?? defaultGroupBy(range.from, range.to);

    // Columns are UTC timestamps without a zone: convert to India time
    // before taking the date, so each sale lands on its business day.
    const start = range.start.toISOString();
    const end = range.end.toISOString();
    const [invoiceDays, paymentDays] = await Promise.all([
      this.prisma.$queryRaw<
        { day: string; billed: number; invoices: number }[]
      >`
        SELECT to_char(("invoiceDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
               COALESCE(SUM("totalAmount"), 0)::float8 AS billed,
               COUNT(*)::int AS invoices
        FROM "invoices"
        WHERE "companyId" = ${companyId}
          AND "invoiceDate" >= (${start}::timestamptz AT TIME ZONE 'UTC')
          AND "invoiceDate" <= (${end}::timestamptz AT TIME ZONE 'UTC')
          AND "status" <> 'CANCELLED'
        GROUP BY 1
      `,
      this.prisma.$queryRaw<{ day: string; collected: number }[]>`
        SELECT to_char(("paymentDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
               COALESCE(SUM("amount"), 0)::float8 AS collected
        FROM "payments"
        WHERE "companyId" = ${companyId}
          AND "paymentDate" >= (${start}::timestamptz AT TIME ZONE 'UTC')
          AND "paymentDate" <= (${end}::timestamptz AT TIME ZONE 'UTC')
        GROUP BY 1
      `,
    ]);

    const billedByDay = new Map(invoiceDays.map((r) => [r.day, r]));
    const collectedByDay = new Map(
      paymentDays.map((r) => [r.day, r.collected]),
    );
    const round = (n: number) => Math.round(n * 100) / 100;

    const points = buildTrendBuckets(range.from, range.to, groupBy).map(
      (bucket) => {
        let billed = 0;
        let collected = 0;
        let invoices = 0;
        for (let day = bucket.from; day <= bucket.to; ) {
          const inv = billedByDay.get(day);
          billed += inv?.billed ?? 0;
          invoices += inv?.invoices ?? 0;
          collected += collectedByDay.get(day) ?? 0;
          day = addDays(day, 1);
        }
        return {
          from: bucket.from,
          to: bucket.to,
          billed: round(billed),
          collected: round(collected),
          invoices,
        };
      },
    );

    return { groupBy, from: range.from, to: range.to, points };
  }
}

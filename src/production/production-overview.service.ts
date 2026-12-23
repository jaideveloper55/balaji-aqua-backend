import { Injectable } from '@nestjs/common';
import { Prisma, ProductionStatus, QualityResult } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  dateToDay,
  dayToDate,
  todayIST,
} from '../delivery-orders/delivery-time';
import { addDays } from '../dashboard/sales-trend-buckets';
import { addCosts, percent, round2, toCostSplit } from './production-math';
import { costsFromRow } from './production.mapper';

const { IN_PROGRESS, COMPLETED, HALTED } = ProductionStatus;

const runSums = {
  producedUnits: true,
  wastageUnits: true,
  inputLitres: true,
  outputLitres: true,
  totalCost: true,
} satisfies Prisma.ProductionBatchSumAggregateInputType;

type RunSums = Record<keyof typeof runSums, Prisma.Decimal | number | null>;
interface Group {
  status: ProductionStatus;
  _sum: RunSums;
}

const total = (groups: Group[], key: keyof RunSums) =>
  round2(groups.reduce((sum, g) => sum + Number(g._sum[key] ?? 0), 0));

// A running batch has all its water and cost booked but little output yet,
// so ratios (efficiency, wastage, cost per litre) only use runs that ended.
const ended = <T extends Group>(groups: T[]) =>
  groups.filter((g) => g.status !== IN_PROGRESS);

const efficiency = (groups: Group[]) =>
  percent(
    total(ended(groups), 'outputLitres'),
    total(ended(groups), 'inputLitres'),
  );

@Injectable()
export class ProductionOverviewService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Everything above and inside the Overview tab, in one call.
   * Today and trend follow the India day; ratios and costs are month to date.
   */
  async getOverview(companyId: string, days = 7, now = new Date()) {
    const today = todayIST(now);
    const trendFrom = addDays(today, 1 - days);
    const upToToday = (from: string) => ({
      gte: dayToDate(from),
      lte: dayToDate(today),
    });

    const [byDay, month, byStatus, pendingQualityChecks, totalQualityChecks] =
      await Promise.all([
        this.prisma.productionBatch.groupBy({
          by: ['date', 'status'],
          where: { companyId, date: upToToday(trendFrom) },
          _sum: runSums,
        }),
        this.prisma.productionBatch.groupBy({
          by: ['status'],
          where: { companyId, date: upToToday(`${today.slice(0, 7)}-01`) },
          _sum: {
            ...runSums,
            rawWaterCost: true,
            electricityCost: true,
            laborCost: true,
            packagingCost: true,
            chemicalsCost: true,
            maintenanceCost: true,
            othersCost: true,
          },
        }),
        this.prisma.productionBatch.groupBy({
          by: ['status'],
          where: { companyId },
          _count: { _all: true },
        }),
        this.prisma.productionBatch.count({
          where: {
            companyId,
            status: COMPLETED,
            quality: QualityResult.PENDING,
          },
        }),
        this.prisma.qualityCheck.count({ where: { companyId } }),
      ]);

    const onDay = (day: string) =>
      byDay.filter((g) => dateToDay(g.date) === day);
    const count = (s: ProductionStatus) =>
      byStatus.find((g) => g.status === s)?._count._all ?? 0;

    const monthEnded = ended(month);
    const litres = total(monthEnded, 'outputLitres');
    const produced = total(monthEnded, 'producedUnits');
    const wasted = total(monthEnded, 'wastageUnits');

    return {
      stats: {
        totalProductionToday: total(onDay(today), 'outputLitres'),
        totalUnitsToday: total(onDay(today), 'producedUnits'),
        avgCostPerLitre:
          litres > 0 ? round2(total(monthEnded, 'totalCost') / litres) : 0,
        efficiencyPct: efficiency(month),
        wastagePct: percent(wasted, produced + wasted),
        monthlyProduction: total(month, 'outputLitres'),
        activeBatches: count(IN_PROGRESS),
        haltedBatches: count(HALTED),
        pendingQualityChecks,
        totalBatches: byStatus.reduce((sum, g) => sum + g._count._all, 0),
        totalQualityChecks,
      },
      costBreakdown: month
        .map((g) => costsFromRow(g._sum))
        .reduce(addCosts, toCostSplit()),
      // One point per day, quiet days included, so the chart has no gaps
      trends: Array.from({ length: days }, (_, i) => {
        const date = addDays(trendFrom, i);
        const groups = onDay(date);
        return {
          date,
          production: total(groups, 'outputLitres'),
          cost: total(groups, 'totalCost'),
          efficiency: efficiency(groups),
        };
      }),
    };
  }
}

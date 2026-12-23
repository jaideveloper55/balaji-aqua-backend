import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  dateToDay,
  dayToDate,
  nowTimeIST,
} from '../delivery-orders/delivery-time';
import { CostSplit, PRODUCTS } from './production.constants';

export const batchInclude = {
  _count: { select: { qualityChecks: true } },
} satisfies Prisma.ProductionBatchInclude;
export type BatchRow = Prisma.ProductionBatchGetPayload<{
  include: typeof batchInclude;
}>;

export const checkInclude = {
  batch: { select: { batchNo: true, product: true } },
} satisfies Prisma.QualityCheckInclude;
export type CheckRow = Prisma.QualityCheckGetPayload<{
  include: typeof checkInclude;
}>;

type CostColumns = Pick<
  Prisma.ProductionBatchGetPayload<object>,
  `${keyof CostSplit}Cost`
>;

/** Cost columns -> { rawWater, electricity, ... }. Sums from an aggregate can be null. */
export const costsFromRow = (row: {
  [K in keyof CostColumns]: Prisma.Decimal | null;
}): CostSplit => ({
  rawWater: Number(row.rawWaterCost ?? 0),
  electricity: Number(row.electricityCost ?? 0),
  labor: Number(row.laborCost ?? 0),
  packaging: Number(row.packagingCost ?? 0),
  chemicals: Number(row.chemicalsCost ?? 0),
  maintenance: Number(row.maintenanceCost ?? 0),
  others: Number(row.othersCost ?? 0),
});

/** { rawWater, electricity, ... } -> cost columns. */
export const costsToColumns = (c: CostSplit) => ({
  rawWaterCost: c.rawWater,
  electricityCost: c.electricity,
  laborCost: c.labor,
  packagingCost: c.packaging,
  chemicalsCost: c.chemicals,
  maintenanceCost: c.maintenance,
  othersCost: c.others,
});

/** "YYYY-MM-DD" -> stored date. Rejects days that don't exist, like 31 Feb. */
export function parseDay(day: string, field = 'date'): Date {
  const date = dayToDate(day);
  if (Number.isNaN(date.getTime()) || dateToDay(date) !== day) {
    throw new BadRequestException(`${field} is not a real calendar date`);
  }
  return date;
}

/** Range on a @db.Date column, both ends included. */
export function dayRange(from?: string, to?: string) {
  if (!from && !to) return undefined;
  if (from && to && from > to) {
    throw new BadRequestException('dateFrom must be on or before dateTo');
  }
  return {
    ...(from ? { gte: parseDay(from, 'dateFrom') } : {}),
    ...(to ? { lte: parseDay(to, 'dateTo') } : {}),
  };
}

/** DB row -> the frontend's `ProductionBatch`. */
export const toBatchView = (b: BatchRow) => ({
  id: b.id,
  batchNo: b.batchNo,
  date: dateToDay(b.date),
  shift: b.shift.toLowerCase(),
  product: b.product,
  productCategory: PRODUCTS[b.product]?.category ?? 'bottle',
  targetUnits: b.targetUnits,
  producedUnits: b.producedUnits,
  wastageUnits: b.wastageUnits,
  inputLitres: Number(b.inputLitres),
  outputLitres: Number(b.outputLitres),
  totalCost: Number(b.totalCost),
  costPerUnit: Number(b.costPerUnit),
  costs: costsFromRow(b),
  status: b.status.toLowerCase(),
  quality: b.quality.toLowerCase(),
  operator: b.operator,
  startTime: nowTimeIST(b.startedAt),
  endTime: b.endedAt ? nowTimeIST(b.endedAt) : null,
  remarks: b.remarks,
  haltReason: b.haltReason,
  qualityCheckCount: b._count.qualityChecks, // for the delete dialog
  createdAt: b.createdAt,
  updatedAt: b.updatedAt,
});

/** DB row -> the frontend's `QualityCheck`. */
export const toCheckView = (c: CheckRow) => ({
  id: c.id,
  batchId: c.batchId,
  batchNo: c.batch.batchNo,
  product: c.batch.product,
  date: dateToDay(c.date),
  tds: c.tds,
  ph: c.ph,
  temperature: c.temperature,
  hardness: c.hardness,
  chlorine: c.chlorine,
  result: c.result.toLowerCase(),
  inspector: c.inspector,
  remarks: c.remarks,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

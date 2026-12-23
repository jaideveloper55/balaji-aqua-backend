import { QualityResult } from '@prisma/client';
import {
  COST_KEYS,
  CostSplit,
  ReadingKey,
  Readings,
  SAFE_RANGES,
} from './production.constants';

// Pure rules, no database: easy to read and to unit test.

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** part / whole as a percentage with one decimal; 0 when there is nothing to divide by. */
export const percent = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0;

/** PASS only when every reading is inside its safe range. */
export const qualityResult = (readings: Readings): QualityResult =>
  (Object.keys(SAFE_RANGES) as ReadingKey[]).every(
    (k) =>
      readings[k] >= SAFE_RANGES[k].min && readings[k] <= SAFE_RANGES[k].max,
  )
    ? QualityResult.PASS
    : QualityResult.FAIL;

/** Uses the target until something has been produced, so a new batch shows an estimate. */
export const costPerUnit = (
  totalCost: number,
  producedUnits: number,
  targetUnits: number,
) => {
  const units = producedUnits || targetUnits;
  return units > 0 ? round2(totalCost / units) : 0;
};

/** Fills missing heads with 0. */
export const toCostSplit = (costs: Partial<CostSplit> = {}): CostSplit =>
  Object.fromEntries(
    COST_KEYS.map((k) => [k, round2(costs[k] ?? 0)]),
  ) as CostSplit;

export const sumCosts = (split: CostSplit) =>
  round2(COST_KEYS.reduce((sum, k) => sum + split[k], 0));

export const addCosts = (a: CostSplit, b: CostSplit): CostSplit =>
  Object.fromEntries(
    COST_KEYS.map((k) => [k, round2(a[k] + b[k])]),
  ) as CostSplit;

/**
 * Fits a split to a new total when only the total was edited.
 * "others" takes the difference. If the new total is below the named heads,
 * those shrink in proportion, so the parts still add up to the total.
 */
export function fitCostsToTotal(split: CostSplit, total: number): CostSplit {
  const named = round2(sumCosts(split) - split.others);
  if (total >= named) return { ...split, others: round2(total - named) };

  // Round the running total, not each part, so no paisa is lost or goes negative
  const fitted = toCostSplit();
  let before = 0;
  let given = 0;
  for (const k of COST_KEYS) {
    if (k === 'others') continue;
    before += split[k];
    const upTo = round2((before / named) * total);
    fitted[k] = round2(upTo - given);
    given = upTo;
  }
  return fitted;
}

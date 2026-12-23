import { Transform } from 'class-transformer';
import {
  ProductionShift,
  ProductionStatus,
  QualityResult,
} from '@prisma/client';

/** Trims text, so "   " counts as empty. */
export const Trim = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  );

/** Trims and upper-cases: batch numbers, and the API's lower-case enum values. */
export const Upper = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  );

// The API speaks lower-case ("in_progress"), like the frontend; the database upper-case.
const lower = (values: Record<string, string>) =>
  Object.values(values).map((v) => v.toLowerCase());
export const SHIFTS = lower(ProductionShift);
export const STATUSES = lower(ProductionStatus);
export const RESULTS = lower(QualityResult);

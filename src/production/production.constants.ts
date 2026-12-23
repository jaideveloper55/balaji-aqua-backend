// Plant rules. Keep in step with the frontend's Production.constants.ts.

export type ProductCategory = 'jar' | 'bottle' | 'can';

/** What the line can fill, and the litres one unit holds. */
export const PRODUCTS: Record<
  string,
  { litres: number; category: ProductCategory }
> = {
  '20L Jar': { litres: 20, category: 'jar' },
  '1L Bottle': { litres: 1, category: 'bottle' },
  '500ml Bottle': { litres: 0.5, category: 'bottle' },
  '250ml Cup': { litres: 0.25, category: 'can' },
};
export const PRODUCT_NAMES = Object.keys(PRODUCTS);

/** Safe water ranges, both ends included (IS 10500). Outside = the check fails. */
export const SAFE_RANGES = {
  tds: { min: 50, max: 150 },
  ph: { min: 6.5, max: 8.5 },
  temperature: { min: 20, max: 28 },
  hardness: { min: 30, max: 100 },
  chlorine: { min: 0, max: 0.5 },
} as const;
export type ReadingKey = keyof typeof SAFE_RANGES;
export type Readings = Record<ReadingKey, number>;

/** Largest believable readings. These only catch typing mistakes. */
export const READING_LIMITS: Readings = {
  tds: 5000,
  ph: 14,
  temperature: 100,
  hardness: 5000,
  chlorine: 20,
};

/** Cost heads, named like the frontend's CostBreakdown. */
export const COST_KEYS = [
  'rawWater',
  'electricity',
  'labor',
  'packaging',
  'chemicals',
  'maintenance',
  'others',
] as const;
export type CostKey = (typeof COST_KEYS)[number];
export type CostSplit = Record<CostKey, number>;

export const MAX_EXPORT_ROWS = 10_000;

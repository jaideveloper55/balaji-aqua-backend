import {
  costPerUnit,
  fitCostsToTotal,
  percent,
  qualityResult,
  sumCosts,
  toCostSplit,
} from './production-math';
import { toCsv } from './production-csv';

const safe = {
  tds: 85,
  ph: 7.2,
  temperature: 24,
  hardness: 65,
  chlorine: 0.2,
};

describe('qualityResult', () => {
  it('passes inside the ranges, ends included', () => {
    expect(qualityResult(safe)).toBe('PASS');
    expect(
      qualityResult({
        tds: 150,
        ph: 6.5,
        temperature: 28,
        hardness: 30,
        chlorine: 0,
      }),
    ).toBe('PASS');
  });

  it.each([
    ['tds', 150.1],
    ['ph', 6.4],
    ['temperature', 19.9],
    ['hardness', 101],
    ['chlorine', 0.51],
  ])('fails when only %s is outside', (key, value) => {
    expect(qualityResult({ ...safe, [key]: value })).toBe('FAIL');
  });
});

describe('costs', () => {
  const split = toCostSplit({ rawWater: 100, electricity: 200, others: 50 });

  it('puts a higher total into "others" and keeps the named heads', () => {
    expect(fitCostsToTotal(split, 500)).toEqual({ ...split, others: 200 });
  });

  it('takes a lower total from "others" first', () => {
    expect(fitCostsToTotal(split, 310)).toEqual({ ...split, others: 10 });
  });

  it('shrinks the named heads when the total is below them', () => {
    expect(fitCostsToTotal(split, 150)).toEqual(
      toCostSplit({ rawWater: 50, electricity: 100 }),
    );
  });

  it('always adds up exactly and never goes negative', () => {
    const thirds = toCostSplit({
      rawWater: 33.33,
      electricity: 33.33,
      labor: 33.34,
      packaging: 0.01,
      maintenance: 0.01,
    });
    for (const total of [0, 0.01, 0.02, 1, 10, 49.99, 99.99, 100.02, 5000]) {
      const fitted = fitCostsToTotal(thirds, total);
      expect(sumCosts(fitted)).toBe(total);
      expect(Math.min(...Object.values(fitted))).toBeGreaterThanOrEqual(0);
    }
  });

  it('costs a batch by its target until something is produced', () => {
    expect(costPerUnit(21450, 0, 500)).toBe(42.9);
    expect(costPerUnit(21450, 487, 500)).toBe(44.05);
  });
});

it('percent never divides by zero', () => {
  expect(percent(9740, 10000)).toBe(97.4);
  expect(percent(5, 0)).toBe(0);
});

it('CSV quotes text and disarms formulas', () => {
  const csv = toCsv(
    ['A', 'B'],
    [
      ['say "hi", ok', '=SUM(A1)'],
      [-5, null],
    ],
  );
  expect(csv.toString('utf-8')).toBe(
    '\ufeffA,B\n"say ""hi"", ok",\'=SUM(A1)\n-5,',
  );
});

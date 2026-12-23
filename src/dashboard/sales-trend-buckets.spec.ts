import {
  buildTrendBuckets,
  daysBetween,
  defaultGroupBy,
} from './sales-trend-buckets';

describe('sales trend buckets', () => {
  it('makes one bucket per day for daily grouping', () => {
    const buckets = buildTrendBuckets('2026-12-01', '2026-12-03', 'day');
    expect(buckets).toEqual([
      { from: '2026-12-01', to: '2026-12-01' },
      { from: '2026-12-02', to: '2026-12-02' },
      { from: '2026-12-03', to: '2026-12-03' },
    ]);
  });

  it('crosses month and year ends for daily grouping', () => {
    const buckets = buildTrendBuckets('2026-12-30', '2027-01-02', 'day');
    expect(buckets.map((b) => b.from)).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
  });

  it('makes 7-day weeks and clips the last one to the range', () => {
    const buckets = buildTrendBuckets('2026-10-01', '2026-10-17', 'week');
    expect(buckets).toEqual([
      { from: '2026-10-01', to: '2026-10-07' },
      { from: '2026-10-08', to: '2026-10-14' },
      { from: '2026-10-15', to: '2026-10-17' },
    ]);
  });

  it('makes calendar months, clipped at both ends, including February', () => {
    const buckets = buildTrendBuckets('2026-01-15', '2026-03-10', 'month');
    expect(buckets).toEqual([
      { from: '2026-01-15', to: '2026-01-31' },
      { from: '2026-02-01', to: '2026-02-28' },
      { from: '2026-03-01', to: '2026-03-10' },
    ]);
  });

  it('covers every day exactly once', () => {
    for (const groupBy of ['day', 'week', 'month'] as const) {
      const buckets = buildTrendBuckets('2026-01-01', '2026-12-31', groupBy);
      const covered = buckets.reduce(
        (sum, b) => sum + daysBetween(b.from, b.to),
        0,
      );
      expect(covered).toBe(365);
    }
  });

  it('picks day, week or month from the range length', () => {
    expect(defaultGroupBy('2026-12-18', '2026-12-18')).toBe('day');
    expect(defaultGroupBy('2026-12-01', '2026-12-31')).toBe('day');
    expect(defaultGroupBy('2026-11-01', '2026-12-31')).toBe('week');
    expect(defaultGroupBy('2026-01-01', '2026-12-31')).toBe('month');
  });
});

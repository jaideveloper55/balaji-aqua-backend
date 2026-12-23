export type TrendGroupBy = 'day' | 'week' | 'month';

export interface TrendBucket {
  from: string; // YYYY-MM-DD, inclusive
  to: string; // YYYY-MM-DD, inclusive
}

const DAY_MS = 24 * 60 * 60 * 1000;

const toTime = (iso: string) => Date.parse(`${iso}T00:00:00.000Z`);
const toIso = (time: number) => new Date(time).toISOString().slice(0, 10);

export const addDays = (iso: string, days: number) =>
  toIso(toTime(iso) + days * DAY_MS);

export const daysBetween = (from: string, to: string) =>
  Math.round((toTime(to) - toTime(from)) / DAY_MS) + 1;

const endOfMonth = (iso: string) => {
  const [y, m] = iso.split('-').map(Number);
  // Day 0 of the next month = last day of this month (m is 1-based).
  return toIso(Date.UTC(y, m, 0));
};

/** Same rule the dashboard uses: daily up to a month, weekly up to ~4 months, then monthly. */
export const defaultGroupBy = (from: string, to: string): TrendGroupBy => {
  const span = daysBetween(from, to);
  if (span <= 31) return 'day';
  if (span <= 120) return 'week';
  return 'month';
};

/**
 * Splits [from, to] (business dates, YYYY-MM-DD) into consecutive buckets.
 * Weeks are 7-day runs from `from`; months are calendar months clipped to
 * the range. Every date in the range belongs to exactly one bucket.
 */
export function buildTrendBuckets(
  from: string,
  to: string,
  groupBy: TrendGroupBy,
): TrendBucket[] {
  const buckets: TrendBucket[] = [];
  let cur = from;
  while (cur <= to) {
    const next =
      groupBy === 'day'
        ? cur
        : groupBy === 'week'
          ? addDays(cur, 6)
          : endOfMonth(cur);
    const last = next > to ? to : next;
    buckets.push({ from: cur, to: last });
    cur = addDays(last, 1);
  }
  return buckets;
}

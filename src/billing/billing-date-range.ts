import { BadRequestException } from '@nestjs/common';

export const formatBillingDate = (date: Date): string =>
  date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/** Business-day boundaries are independent of the API server's timezone. */
export function resolveBillingDateRange(
  input: { date?: string; dateFrom?: string; dateTo?: string },
  now = new Date(),
) {
  const from =
    input.dateFrom ?? input.dateTo ?? input.date ?? formatBillingDate(now);
  const to = input.dateTo ?? input.dateFrom ?? input.date ?? from;
  const parse = (value: string) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      Number.isNaN(date.getTime()) ||
      date.toISOString().slice(0, 10) !== value
    ) {
      throw new BadRequestException(
        'Please choose a valid report date in YYYY-MM-DD format.',
      );
    }
    return date.getTime();
  };
  const fromTime = parse(from);
  const toTime = parse(to);
  if (fromTime > toTime) {
    throw new BadRequestException(
      'Report start date must be on or before the end date.',
    );
  }
  const indiaOffset = 330 * 60 * 1000;
  return {
    start: new Date(fromTime - indiaOffset),
    end: new Date(toTime - indiaOffset + 24 * 60 * 60 * 1000 - 1),
    isRange: from !== to,
    from,
    to,
  };
}

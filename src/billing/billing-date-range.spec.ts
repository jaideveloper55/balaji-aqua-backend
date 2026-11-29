import { resolveBillingDateRange } from './billing-date-range';

describe('Billing report calendar dates', () => {
  it('uses the full Indian business day independent of the server timezone', () => {
    expect(resolveBillingDateRange({ date: '2026-11-24' })).toMatchObject({
      from: '2026-11-24',
      to: '2026-11-24',
      isRange: false,
      start: new Date('2026-11-23T18:30:00.000Z'),
      end: new Date('2026-11-24T18:29:59.999Z'),
    });
  });

  it('defaults to today in India across UTC midnight', () => {
    const range = resolveBillingDateRange(
      {},
      new Date('2026-11-23T19:00:00.000Z'),
    );
    expect(range.from).toBe('2026-11-24');
  });

  it('accepts a date range and one-sided single-day selections', () => {
    expect(
      resolveBillingDateRange({ dateFrom: '2026-11-01', dateTo: '2026-11-24' })
        .isRange,
    ).toBe(true);
    expect(resolveBillingDateRange({ dateFrom: '2026-11-24' }).to).toBe(
      '2026-11-24',
    );
    expect(resolveBillingDateRange({ dateTo: '2026-11-24' }).from).toBe(
      '2026-11-24',
    );
  });

  it.each([
    { date: '2026-02-30' },
    { date: 'bad-date' },
    { dateFrom: '2026-11-24', dateTo: '2026-11-01' },
  ])('rejects an invalid or reversed date range: %j', (input) => {
    expect(() => resolveBillingDateRange(input)).toThrow();
  });
});

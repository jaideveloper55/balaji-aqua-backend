import { dayToDate } from '../delivery-orders/delivery-time';
import { documentProblem, documentsOf } from './employee-documents';

const TODAY = '2026-12-31';
const complete = {
  job: 'driver',
  aadhaar: '111122223333',
  pan: 'ABCDE1234F',
  licence: 'TN09 20190012345',
  licenceExpiry: dayToDate('2028-05-01'),
  policeVerified: true,
};
const documents = (over: Partial<typeof complete> | Record<string, unknown>) =>
  documentsOf({ ...complete, ...over }, TODAY);
const problem = (over: Record<string, unknown> = {}) =>
  documentProblem(documents(over));
const endsOn = (day: string) => ({ licenceExpiry: dayToDate(day) });

describe('documentsOf', () => {
  it('asks only drivers for a licence', () => {
    expect(documents({}).map((d) => d.key)).toContain('licence');
    expect(documents({ job: 'helper' }).map((d) => d.key)).toEqual([
      'aadhaar',
      'pan',
      'police',
    ]);
  });

  it.each([
    ['2027-02-15', 'ok', 'Valid till 15 Feb 2027'], // 46 days
    ['2027-02-14', 'expiring', 'Valid till 14 Feb 2027'], // 45 days
    ['2026-12-31', 'expiring', 'Valid till 31 Dec 2026'], // still good today
    ['2026-12-30', 'expired', 'Expired 30 Dec 2026'],
  ])('a licence until %s is %s', (day, state, text) => {
    const licence = documents(endsOn(day)).find((d) => d.key === 'licence');
    expect(licence).toMatchObject({ state, text });
  });
});

describe('documentProblem', () => {
  it('is null when everything is there', () => {
    expect(problem()).toBeNull();
  });

  it('names one missing paper, and counts more', () => {
    expect(problem({ pan: null })).toBe('PAN missing');
    expect(problem({ pan: null, aadhaar: null })).toBe('2 documents missing');
  });

  it('puts the licence first, as they must not drive', () => {
    expect(problem({ ...endsOn('2026-12-01'), pan: null })).toBe(
      'Licence expired',
    );
    expect(problem({ ...endsOn('2027-01-10'), pan: null })).toBe(
      'Licence ends soon',
    );
  });
});

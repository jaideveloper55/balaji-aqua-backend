import { AttendanceStatus } from '@prisma/client';
import {
  closedDay,
  daysIn,
  Employment,
  Mark,
  monthRange,
  onStaff,
  summariseMonth,
  workingDaysIn,
} from './attendance-math';

const { PRESENT, HALF_DAY, LEAVE, ABSENT } = AttendanceStatus;
const worker: Employment = { joinedOn: '2024-01-01', leftOn: null };
const mark = (status: AttendanceStatus, checkIn?: string): Mark => ({
  status,
  checkIn: checkIn ?? null,
  checkOut: null,
  note: null,
});
const summary = (
  marks: Record<string, Mark>,
  { month = '2026-11', today = '2026-12-31', who = worker } = {},
) => summariseMonth(who, new Map(Object.entries(marks)), month, today);

describe('days', () => {
  it('knows Sundays and holidays', () => {
    expect(closedDay('2026-11-15')).toBe('weekoff');
    expect(closedDay('2026-12-25')).toBe('holiday');
    expect(closedDay('2026-11-16')).toBeNull();
  });

  it('a holiday on a Sunday is a holiday, as its overtime pays more', () => {
    expect(closedDay('2026-11-08')).toBe('holiday');
  });

  it('counts working days without Sundays and holidays', () => {
    expect(workingDaysIn('2026-12-24', '2026-12-28')).toEqual([
      '2026-12-24', // Friday 25 is Christmas, Sunday 27 is off
      '2026-12-26',
      '2026-12-28',
    ]);
    expect(workingDaysIn('2026-11-01', '2026-11-30')).toHaveLength(25);
  });

  it('crosses months and years', () => {
    expect(daysIn('2026-12-31', '2027-01-01')).toEqual([
      '2026-12-31',
      '2027-01-01',
    ]);
    expect(daysIn('2026-12-31', '2026-12-30')).toEqual([]);
  });

  it('knows how long each month is', () => {
    expect(monthRange('2026-12').to).toBe('2026-12-31');
    expect(monthRange('2027-02').to).toBe('2027-02-28');
    expect(monthRange('2028-02').to).toBe('2028-02-29');
  });

  it('counts the first and the last working day as on the staff', () => {
    const who = { joinedOn: '2026-11-10', leftOn: '2026-11-20' };
    expect(onStaff(who, '2026-11-09')).toBe(false);
    expect(onStaff(who, '2026-11-10')).toBe(true);
    expect(onStaff(who, '2026-11-20')).toBe(true);
    expect(onStaff(who, '2026-11-21')).toBe(false);
  });
});

describe('summariseMonth', () => {
  it('counts each status, and a half day as half', () => {
    expect(
      summary({
        '2026-11-02': mark(PRESENT, '09:00'),
        '2026-11-03': mark(PRESENT, '09:00'),
        '2026-11-04': mark(HALF_DAY, '09:00'),
        '2026-11-05': mark(LEAVE),
        '2026-11-06': mark(ABSENT),
      }),
    ).toEqual({
      present: 2,
      halfDay: 1,
      leave: 1,
      absent: 1,
      late: 0,
      unmarked: 20, // of 25 working days
      daysWorked: 2.5,
      percent: 50,
    });
  });

  it('is late only after the 15 minutes of grace, and only on a full day', () => {
    const late = (m: Mark) => summary({ '2026-11-02': m }).late;
    expect(late(mark(PRESENT, '09:15'))).toBe(0);
    expect(late(mark(PRESENT, '09:16'))).toBe(1);
    expect(late(mark(HALF_DAY, '13:00'))).toBe(0);
    expect(late(mark(PRESENT))).toBe(0);
  });

  it('stops at today: planned leave is not a missed day yet', () => {
    const marks = {
      '2026-11-02': mark(PRESENT, '09:00'),
      '2026-11-05': mark(LEAVE),
    };
    expect(summary(marks, { today: '2026-11-03' })).toMatchObject({
      present: 1,
      leave: 0,
      unmarked: 1,
      percent: 100,
    });
  });

  it('leaves out the days before joining and after leaving', () => {
    const who = { joinedOn: '2026-11-10', leftOn: '2026-11-12' };
    expect(summary({}, { who }).unmarked).toBe(3);
  });

  it('counts work on a Sunday, but never asks to mark one', () => {
    const sunday = { '2026-11-15': mark(PRESENT, '09:00') };
    expect(summary(sunday)).toMatchObject({ present: 1, unmarked: 25 });
  });

  it('has no percent before anything is marked', () => {
    expect(summary({}).percent).toBeNull();
  });
});

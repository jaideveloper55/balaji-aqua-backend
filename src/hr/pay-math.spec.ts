import { AdvanceType, AttendanceStatus, PayType } from '@prisma/client';
import { workingDaysIn } from './attendance-math';
import {
  AdvanceDue,
  hourlyRate,
  overtimeAmount,
  PayInput,
  Payslip,
  workOutPay,
} from './pay-math';

// November 2026 has 25 working days, so 25,000 a month is 1,000 a day
const MONTH = '2026-11';
const TODAY = '2026-12-31';
const SUNDAY = '2026-11-15';
const DAYS = workingDaysIn('2026-11-01', '2026-11-30');

/** Present on every working day, except the ones given. */
const marks = (others: Record<string, AttendanceStatus> = {}) =>
  new Map(
    Object.entries({
      ...Object.fromEntries(DAYS.map((d) => [d, AttendanceStatus.PRESENT])),
      ...others,
    }).map(([day, status]) => [
      day,
      { status, checkIn: null, checkOut: null, note: null },
    ]),
  );
const pay = (over: Partial<PayInput> = {}, month = MONTH, today = TODAY) =>
  workOutPay(
    {
      employeeId: 'e1',
      joinedOn: '2024-01-01',
      leftOn: null,
      payType: PayType.MONTHLY,
      payRate: 25000,
      hra: 0,
      conveyance: 0,
      food: 0,
      pf: false,
      marks: marks(),
      unpaidLeaves: [],
      overtime: [],
      adjustment: null,
      advances: [],
      ...over,
    },
    month,
    today,
  );
const line = (slip: Payslip, label: string) =>
  [...slip.earnings, ...slip.deductions].find((l) => l.label === label);
const { ABSENT, HALF_DAY, LEAVE, PRESENT } = AttendanceStatus;

describe('monthly pay', () => {
  it('is the full salary when nothing was missed', () => {
    expect(pay()).toMatchObject({
      workingDays: 25,
      daysWorked: 25,
      unpaidDays: 0,
      gross: 25000,
      cuts: 0,
      net: 25000,
    });
  });

  it("cuts a day's pay for an absent day and half for a half day", () => {
    const slip = pay({
      marks: marks({ '2026-11-02': ABSENT, '2026-11-03': HALF_DAY }),
    });
    expect(slip.net).toBe(23500);
    expect(line(slip, 'Days not worked')).toEqual({
      label: 'Days not worked',
      detail: '1.5 days',
      amount: 1500,
    });
  });

  it('cuts unpaid leave, not paid leave', () => {
    const slip = pay({
      marks: marks({ '2026-11-02': LEAVE, '2026-11-03': LEAVE }),
      unpaidLeaves: [{ from: '2026-11-03', to: '2026-11-03' }],
    });
    expect(slip).toMatchObject({ paidLeave: 1, unpaidDays: 1, net: 24000 });
  });

  it('never cuts for a day off: half a day worked on a Sunday is extra', () => {
    expect(pay({ marks: marks({ [SUNDAY]: HALF_DAY }) }).net).toBe(25000);
    expect(pay({ marks: marks({ [SUNDAY]: ABSENT }) }).net).toBe(25000);
  });

  it('pays unmarked days, but reports them', () => {
    expect(pay({ marks: new Map() })).toMatchObject({
      unmarked: 25,
      net: 25000,
    });
  });

  it('pays only the share after joining in the middle of the month', () => {
    const slip = pay({ joinedOn: '2026-11-16', hra: 2500 }); // 13 of 25 days
    expect(line(slip, 'Basic salary')).toEqual({
      label: 'Basic salary',
      detail: '13 of 25 working days',
      amount: 13000,
    });
    expect(line(slip, 'House rent')?.amount).toBe(1300);
  });

  it('takes provident fund from the basic pay that was earned', () => {
    const slip = pay({
      pf: true,
      hra: 5000,
      marks: marks({ '2026-11-02': ABSENT }),
    });
    expect(line(slip, 'Provident fund')?.amount).toBe(2880); // 12% of 24,000
    expect(slip.net).toBe(30000 - 1000 - 2880);
  });

  it('ignores marks after today', () => {
    const planned = marks({ '2026-11-20': ABSENT });
    expect(pay({ marks: planned }, MONTH, '2026-11-10').net).toBe(25000);
  });
});

describe('daily pay', () => {
  const daily = { payType: PayType.DAILY, payRate: 600 };

  it('pays the days worked and nothing else', () => {
    const slip = pay({
      ...daily,
      hra: 5000,
      marks: marks({ '2026-11-02': ABSENT, '2026-11-03': HALF_DAY }),
    });
    expect(slip).toMatchObject({ daysWorked: 23.5, net: 14100, cuts: 0 });
    expect(line(slip, 'Daily wage')?.detail).toBe('23.5 days × ₹600');
  });

  it('pays work on a Sunday', () => {
    expect(pay({ ...daily, marks: marks({ [SUNDAY]: PRESENT }) }).net).toBe(
      26 * 600,
    );
  });
});

describe('overtime', () => {
  it('takes the hourly rate from 240 hours a month, or 8 a day', () => {
    expect(hourlyRate({ payType: PayType.MONTHLY, payRate: 18000 })).toBe(75);
    expect(hourlyRate({ payType: PayType.DAILY, payRate: 600 })).toBe(75);
  });

  it('pays 1.5 on a working day, 2 on a Sunday and 2.5 on a holiday', () => {
    expect(overtimeAmount('2026-11-16', 2, 100)).toBe(300);
    expect(overtimeAmount(SUNDAY, 2, 100)).toBe(400);
    expect(overtimeAmount('2026-11-08', 2, 100)).toBe(500);
  });

  it('is one line with all the hours', () => {
    const slip = pay({
      payRate: 24000,
      overtime: [
        { date: '2026-11-16', hours: 2.5 },
        { date: SUNDAY, hours: 1 },
      ],
    });
    expect(line(slip, 'Overtime')).toEqual({
      label: 'Overtime',
      detail: '3.5 hrs',
      amount: 575, // 2.5 × 100 × 1.5 + 1 × 100 × 2
    });
  });
});

describe('bonus, cuts and advances', () => {
  const advance = (over: Partial<AdvanceDue> = {}): AdvanceDue => ({
    id: 'a1',
    type: AdvanceType.SALARY,
    monthly: 5000,
    owed: 5000,
    givenOn: '2026-09-05',
    ...over,
  });
  const loan = (over: Partial<AdvanceDue> = {}) =>
    advance({ id: 'l1', type: AdvanceType.LOAN, monthly: 2000, ...over });

  it('shows the reason of a bonus or cut', () => {
    const slip = pay({ adjustment: { bonus: 1000, cut: 300, note: 'Pongal' } });
    expect(slip).toMatchObject({ gross: 26000, cuts: 300, net: 25700 });
    expect(line(slip, 'Bonus')?.detail).toBe('Pongal');
    expect(line(slip, 'Other cut')?.detail).toBe('Pongal');
  });

  it('cuts an advance in full and a loan by its monthly amount', () => {
    const slip = pay({ advances: [advance(), loan({ owed: 15000 })] });
    expect(slip.advanceCuts).toEqual([
      { advanceId: 'a1', amount: 5000 },
      { advanceId: 'l1', amount: 2000 },
    ]);
    expect(line(slip, 'Salary advance')?.detail).toBe('Taken on 5 Sep');
    expect(line(slip, 'Company loan')?.detail).toBe('₹13,000 still to return');
    expect(slip.net).toBe(18000);
  });

  it('ends a loan with what is left of it', () => {
    const slip = pay({ advances: [loan({ owed: 700 })] });
    expect(line(slip, 'Company loan')).toMatchObject({
      detail: 'Last cut',
      amount: 700,
    });
  });

  it('never takes more than the pay, and advances go before loans', () => {
    const slip = pay({
      payRate: 6000,
      advances: [loan({ owed: 9000 }), advance({ owed: 5000 })],
    });
    expect(slip.advanceCuts).toEqual([
      { advanceId: 'a1', amount: 5000 },
      { advanceId: 'l1', amount: 1000 },
    ]);
    expect(slip.net).toBe(0);
  });

  it('skips what is returned, or finds nothing left to cut from', () => {
    expect(pay({ advances: [advance({ owed: 0 })] }).advanceCuts).toEqual([]);
    const broke = pay({
      adjustment: { bonus: 0, cut: 30000, note: 'Broken jars' },
      advances: [advance()],
    });
    expect(broke).toMatchObject({ net: 0, advanceCuts: [] });
  });
});

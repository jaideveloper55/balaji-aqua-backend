import { AdvanceType, AttendanceStatus, PayType } from '@prisma/client';
import { round2 } from '../production/production-math';
import {
  closedDay,
  DayMarks,
  daysIn,
  Employment,
  monthRange,
  onStaff,
  summariseMonth,
} from './attendance-math';
import { rupees, shortDate } from './hr-text';
import { OVERTIME_TIMES, PF_RATE } from './hr.constants';

// Pure rules, no database. Every line of a payslip is in whole rupees.

export interface PayRate {
  payType: PayType;
  payRate: number; // ₹ a month, or ₹ a day
}

/** Everything one worker's pay for one month depends on. */
export interface PayInput extends PayRate, Employment {
  employeeId: string;
  hra: number;
  conveyance: number;
  food: number;
  pf: boolean;
  marks: DayMarks;
  unpaidLeaves: { from: string; to: string }[]; // approved ones
  overtime: { date: string; hours: number }[]; // approved ones
  adjustment: { bonus: number; cut: number; note: string } | null;
  advances: AdvanceDue[]; // oldest first
}

export interface AdvanceDue {
  id: string;
  type: AdvanceType;
  monthly: number;
  owed: number;
  givenOn: string;
}

/** One line of a payslip, always a positive amount. */
export interface PayLine {
  label: string;
  detail?: string;
  amount: number;
}

/** Same shape as the frontend's `Payslip`. Saved as it is when the salary is paid. */
export interface Payslip {
  employeeId: string;
  month: string;
  payType: 'monthly' | 'daily';
  workingDays: number;
  daysWorked: number;
  paidLeave: number;
  unpaidDays: number; // absent, half days and unpaid leave
  unmarked: number; // days nobody marked yet
  earnings: PayLine[];
  deductions: PayLine[];
  gross: number;
  cuts: number;
  net: number;
  advanceCuts: { advanceId: string; amount: number }[];
}

/** What overtime is based on: 30 days of 8 hours, or one 8-hour day. */
export const hourlyRate = ({ payType, payRate }: PayRate) =>
  Math.round(payRate / (payType === PayType.MONTHLY ? 240 : 8));

/** Working day, weekly off or holiday: each has its own rate. */
export const overtimeKind = (date: string) => closedDay(date) ?? 'regular';

export const overtimeAmount = (date: string, hours: number, rate: number) =>
  hours * rate * OVERTIME_TIMES[overtimeKind(date)];

/**
 * The pay rules, in one place:
 * - Monthly staff get the full salary, minus a day's pay for each absent or unpaid leave day and
 *   half for a half day. A day's pay = salary / that month's working days. Paid leave is not cut.
 * - Daily staff get the day rate for the days they worked, nothing for the others.
 * - Joined or left in the middle of the month: only that share of the salary.
 * - Advances are cut last, salary advances before loans, and never more than what is left to pay.
 *   The rest waits for the next salary.
 */
export function workOutPay(p: PayInput, month: string, today: string): Payslip {
  const { from, to } = monthRange(month);
  const openDays = daysIn(from, to).filter((day) => !closedDay(day));
  const employed = openDays.filter((day) => onStaff(p, day));
  const workingDays = openDays.length;
  const share = employed.length / Math.max(workingDays, 1);
  const { daysWorked, unmarked } = summariseMonth(p, p.marks, month, today);

  // Only working days can be missed: half a day's work on a Sunday must not cut any pay
  let paidLeave = 0;
  let unpaidDays = 0;
  for (const day of employed) {
    const status = day <= today ? p.marks.get(day)?.status : undefined;
    if (status === AttendanceStatus.ABSENT) unpaidDays += 1;
    if (status === AttendanceStatus.HALF_DAY) unpaidDays += 0.5;
    if (status === AttendanceStatus.LEAVE) {
      const unpaid = p.unpaidLeaves.some((l) => l.from <= day && day <= l.to);
      if (unpaid) unpaidDays += 1;
      else paidLeave += 1;
    }
  }

  const monthly = p.payType === PayType.MONTHLY;
  const basic = Math.round(p.payRate * (monthly ? share : daysWorked));
  const absence = monthly
    ? Math.min(
        basic,
        Math.round((p.payRate / Math.max(workingDays, 1)) * unpaidDays),
      )
    : 0;
  const extra = (amount: number) => (monthly ? Math.round(amount * share) : 0);
  const rate = hourlyRate(p);
  const sum = <T>(rows: T[], pick: (row: T) => number) =>
    rows.reduce((total, row) => total + pick(row), 0);
  const total = (lines: PayLine[]) => sum(lines, (l) => l.amount);
  const some = (lines: PayLine[]) => lines.filter((l) => l.amount > 0);

  const earnings = some([
    monthly
      ? {
          label: 'Basic salary',
          detail:
            share < 1
              ? `${employed.length} of ${workingDays} working days`
              : undefined,
          amount: basic,
        }
      : {
          label: 'Daily wage',
          detail: `${daysWorked} days × ₹${p.payRate}`,
          amount: basic,
        },
    { label: 'House rent', amount: extra(p.hra) },
    { label: 'Travel', amount: extra(p.conveyance) },
    { label: 'Food', amount: extra(p.food) },
    {
      label: 'Overtime',
      detail: `${round2(sum(p.overtime, (o) => o.hours))} hrs`,
      amount: Math.round(
        sum(p.overtime, (o) => overtimeAmount(o.date, o.hours, rate)),
      ),
    },
    {
      label: 'Bonus',
      detail: p.adjustment?.note,
      amount: p.adjustment?.bonus ?? 0,
    },
  ]);
  const deductions = some([
    {
      label: 'Days not worked',
      detail: `${unpaidDays} days`,
      amount: absence,
    },
    {
      label: 'Provident fund',
      detail: '12% of basic',
      amount: p.pf ? Math.round((basic - absence) * PF_RATE) : 0,
    },
    {
      label: 'Other cut',
      detail: p.adjustment?.note,
      amount: p.adjustment?.cut ?? 0,
    },
  ]);

  const gross = total(earnings);
  let left = Math.max(0, gross - total(deductions));
  const advanceCuts: Payslip['advanceCuts'] = [];
  const isLoan = (a: AdvanceDue) => a.type === AdvanceType.LOAN;
  for (const a of [
    ...p.advances.filter((a) => !isLoan(a)),
    ...p.advances.filter(isLoan),
  ]) {
    const amount = Math.min(a.monthly, a.owed, left);
    if (amount <= 0) continue;
    left -= amount;
    advanceCuts.push({ advanceId: a.id, amount });
    const done = isLoan(a) ? 'Last cut' : `Taken on ${shortDate(a.givenOn)}`;
    deductions.push({
      label: isLoan(a) ? 'Company loan' : 'Salary advance',
      detail:
        a.owed > amount ? `${rupees(a.owed - amount)} still to return` : done,
      amount,
    });
  }

  return {
    employeeId: p.employeeId,
    month,
    payType: monthly ? 'monthly' : 'daily',
    workingDays,
    daysWorked,
    paidLeave: monthly ? paidLeave : 0,
    unpaidDays,
    unmarked,
    earnings,
    deductions,
    gross,
    cuts: total(deductions),
    net: left,
    advanceCuts,
  };
}

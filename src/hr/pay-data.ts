import { LeaveStatus, LeaveType, OvertimeStatus, Prisma } from '@prisma/client';
import { dateToDay, todayIST } from '../delivery-orders/delivery-time';
import { marksByDay } from './attendance-math';
import { employmentOf } from './employee.mapper';
import { inMonth } from './hr-shared';
import { PayInput, Payslip, workOutPay } from './pay-math';

/** Loads everything a worker's pay for one month depends on. */
export const withPay = (month: string) => {
  const date = inMonth(month);
  return {
    marks: { where: { date } },
    leaves: {
      where: {
        type: LeaveType.UNPAID,
        status: LeaveStatus.APPROVED,
        fromDate: { lte: date.lte },
        toDate: { gte: date.gte },
      },
    },
    overtime: { where: { date, status: OvertimeStatus.APPROVED } },
    adjustments: { where: { month } },
    advances: {
      where: { startMonth: { lte: month } },
      include: { cuts: { select: { amount: true } } },
      orderBy: [{ givenOn: 'asc' }, { createdAt: 'asc' }],
    },
    payments: { where: { month } },
  } satisfies Prisma.EmployeeInclude;
};
export type PayRow = Prisma.EmployeeGetPayload<{
  include: ReturnType<typeof withPay>;
}>;

/** How much of an advance the salaries returned so far. */
export const returned = (advance: { cuts: { amount: number }[] }) =>
  advance.cuts.reduce((sum, cut) => sum + cut.amount, 0);

/** DB row -> what the pay rules work with. */
export const toPayInput = (e: PayRow): PayInput => ({
  employeeId: e.id,
  ...employmentOf(e),
  payType: e.payType,
  payRate: Number(e.payRate),
  hra: Number(e.hra),
  conveyance: Number(e.conveyance),
  food: Number(e.food),
  pf: e.pf,
  marks: marksByDay(e.marks),
  unpaidLeaves: e.leaves.map((l) => ({
    from: dateToDay(l.fromDate),
    to: dateToDay(l.toDate),
  })),
  overtime: e.overtime.map((o) => ({
    date: dateToDay(o.date),
    hours: Number(o.hours),
  })),
  adjustment: e.adjustments[0] ?? null,
  advances: e.advances.map((a) => ({
    id: a.id,
    type: a.type,
    monthly: a.monthly,
    owed: a.amount - returned(a),
    givenOn: dateToDay(a.givenOn),
  })),
});

/** The payslip as it was paid, or as it stands now. */
export const slipOf = (e: PayRow, month: string): Payslip =>
  e.payments.length
    ? (e.payments[0].slip as unknown as Payslip)
    : workOutPay(toPayInput(e), month, todayIST());

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OvertimeStatus, Prisma } from '@prisma/client';
import {
  dateToDay,
  dayToDate,
  todayIST,
} from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { PaySalariesDto, SetAdjustmentDto } from './dto/salary.dto';
import { toEmployeeCard } from './employee.mapper';
import {
  assertEmployedIn,
  assertNotPaid,
  employedIn,
  inMonth,
  lockEmployees,
  thisMonth,
  Tx,
} from './hr-shared';
import { masked, monthLabel, rupees } from './hr-text';
import { PayRow, slipOf, withPay } from './pay-data';
import { hourlyRate } from './pay-math';

/** One line of the salary page. `payment: null` = not paid yet, so the slip can still change. */
const toPayView = (e: PayRow, month: string) => {
  const [payment] = e.payments;
  const [adjustment] = e.adjustments;
  return {
    employee: {
      ...toEmployeeCard(e),
      bankAccount: masked(e.bankAccount),
      ifsc: e.ifsc,
      upiId: e.upiId,
    },
    slip: slipOf(e, month),
    payment: payment
      ? {
          id: payment.id,
          mode: payment.mode.toLowerCase(),
          paidOn: dateToDay(payment.paidOn),
        }
      : null,
    adjustment: adjustment
      ? {
          bonus: adjustment.bonus,
          cut: adjustment.cut,
          note: adjustment.note,
        }
      : null,
  };
};

@Injectable()
export class SalaryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Everyone's pay for a month: as it was paid, or worked out now. */
  async findMonth(month: string, companyId: string) {
    const [firstMonth, rows] = await Promise.all([
      this.firstMonth(companyId),
      this.load(this.prisma, month, {
        companyId,
        // Someone paid stays listed, even if their joining or leaving date is changed later
        OR: [employedIn(month), { payments: { some: { month } } }],
      }),
    ]);
    return { month, firstMonth, rows };
  }

  /** Bonus or cut for one month; both 0 removes it. */
  async setAdjustment(dto: SetAdjustmentDto, companyId: string) {
    const { employeeId, month, bonus, cut, note } = dto;
    return this.prisma.$transaction(async (tx) => {
      const [employee] = await lockEmployees(tx, [employeeId], companyId);
      assertEmployedIn(employee, month);
      await assertNotPaid(tx, employee, month);
      await tx.salaryAdjustment.deleteMany({ where: { employeeId, month } });
      if (bonus || cut) {
        if (!note) {
          throw new BadRequestException(
            'Write the reason, it shows on the payslip',
          );
        }
        await tx.salaryAdjustment.create({
          data: { employeeId, month, bonus, cut, note, companyId },
        });
      }
      const [row] = await this.load(tx, month, { id: employeeId });
      const tooMuch = row.slip.cuts - row.slip.gross;
      if (cut && tooMuch > 0) {
        throw new BadRequestException(
          `Only ${rupees(cut - tooMuch)} can be cut`,
        );
      }
      return row;
    });
  }

  /** Writes down that the money was given; it sends nothing. Saves everyone or no one. */
  async pay(
    { month, payments }: PaySalariesDto,
    companyId: string,
    userId: string,
  ) {
    if (month > thisMonth()) {
      throw new BadRequestException(`${monthLabel(month)} has not started yet`);
    }
    const ids = payments.map((p) => p.employeeId);
    return this.prisma.$transaction(async (tx) => {
      await lockEmployees(tx, ids, companyId);
      const employees = await tx.employee.findMany({
        where: { id: { in: ids } },
        include: withPay(month),
      });
      const sent = new Map(payments.map((p) => [p.employeeId, p]));
      const due = employees.map((employee) => {
        assertEmployedIn(employee, month);
        if (employee.payments.length) {
          throw new ConflictException(
            `${employee.name} is already paid for ${monthLabel(month)}`,
          );
        }
        const slip = slipOf(employee, month);
        const { amount, mode } = sent.get(employee.id)!;
        // Attendance may have changed since the page was opened: never save an amount nobody saw
        if (amount !== slip.net) {
          throw new ConflictException(
            `The pay of ${employee.name} is ${rupees(slip.net)} now. Check it and try again.`,
          );
        }
        return { employee, slip, mode };
      });

      const saved = await tx.salaryPayment.createManyAndReturn({
        data: due.map(({ employee, slip, mode }) => ({
          employeeId: employee.id,
          month,
          amount: slip.net,
          mode,
          paidOn: dayToDate(todayIST()),
          slip: slip as unknown as Prisma.InputJsonObject,
          companyId,
          createdById: userId,
        })),
        select: { id: true, employeeId: true },
      });
      const paymentId = new Map(saved.map((p) => [p.employeeId, p.id]));
      await tx.salaryAdvanceCut.createMany({
        data: due.flatMap(({ employee, slip }) =>
          slip.advanceCuts.map((cut) => ({
            ...cut,
            paymentId: paymentId.get(employee.id)!,
          })),
        ),
      });
      for (const { employee } of due.filter(
        (d) => d.employee.overtime.length,
      )) {
        await tx.overtimeEntry.updateMany({
          where: {
            employeeId: employee.id,
            date: inMonth(month),
            status: OvertimeStatus.APPROVED,
          },
          data: {
            status: OvertimeStatus.PAID,
            hourlyRate: hourlyRate({
              payType: employee.payType,
              payRate: Number(employee.payRate),
            }),
          },
        });
      }
      return this.load(tx, month, { id: { in: ids } });
    });
  }

  /** "Mark as not paid": the pay is worked out again, and overtime and advances are open again. */
  async undoPayment(id: string, companyId: string) {
    const payment = await this.prisma.salaryPayment.findFirst({
      where: { id, companyId },
      select: { employeeId: true, month: true },
    });
    if (!payment) throw new NotFoundException('Payment not found');
    const { employeeId, month } = payment;
    await this.prisma.$transaction(async (tx) => {
      await lockEmployees(tx, [employeeId], companyId);
      // Its advance cuts go with it. Count 0 = someone else undid it a moment ago
      const { count } = await tx.salaryPayment.deleteMany({ where: { id } });
      if (!count) throw new NotFoundException('Payment not found');
      await tx.overtimeEntry.updateMany({
        where: {
          employeeId,
          date: inMonth(month),
          status: OvertimeStatus.PAID,
        },
        data: { status: OvertimeStatus.APPROVED, hourlyRate: null },
      });
    });
    return { id };
  }

  // ─── INTERNAL ───────────────────────────────────────────────────────────

  private async load(db: Tx, month: string, where: Prisma.EmployeeWhereInput) {
    const employees = await db.employee.findMany({
      where,
      include: withPay(month),
      orderBy: { seq: 'asc' },
    });
    return employees.map((e) => toPayView(e, month));
  }

  /** How far back the page can go: the first month with a payment or a mark. */
  private async firstMonth(companyId: string) {
    const [paid, marked] = await Promise.all([
      this.prisma.salaryPayment.aggregate({
        where: { companyId },
        _min: { month: true },
      }),
      this.prisma.attendanceMark.aggregate({
        where: { companyId },
        _min: { date: true },
      }),
    ]);
    const months = [thisMonth()];
    if (paid._min.month) months.push(paid._min.month);
    if (marked._min.date) months.push(dateToDay(marked._min.date).slice(0, 7));
    return months.sort()[0];
  }
}

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Employee, OvertimeStatus, Prisma } from '@prisma/client';
import { dateToDay, todayIST } from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { round2 } from '../production/production-math';
import { parseDay } from '../production/production.mapper';
import { CreateOvertimeDto } from './dto/attendance.dto';
import { toEmployeeCard } from './employee.mapper';
import {
  assertNotPaid,
  assertOnStaff,
  inMonth,
  lockEmployees,
} from './hr-shared';
import { OVERTIME_TIMES } from './hr.constants';
import { hourlyRate, overtimeAmount, overtimeKind } from './pay-math';

const withEmployee = { employee: true } satisfies Prisma.OvertimeEntryInclude;
type OvertimeRow = Prisma.OvertimeEntryGetPayload<{
  include: typeof withEmployee;
}>;

const rateNow = ({ payType, payRate }: Employee) =>
  hourlyRate({ payType, payRate: Number(payRate) });

/** DB row -> the frontend's `OvertimeEntry`, with the worker and what it pays. */
const toOvertimeView = (o: OvertimeRow) => {
  const date = dateToDay(o.date);
  const hours = Number(o.hours);
  const rate = o.hourlyRate ?? rateNow(o.employee); // a paid entry keeps the rate it was paid at
  const kind = overtimeKind(date);
  return {
    id: o.id,
    employeeId: o.employeeId,
    date,
    hours,
    reason: o.reason,
    status: o.status.toLowerCase(),
    kind, // regular, weekoff or holiday
    times: OVERTIME_TIMES[kind],
    hourlyRate: rate,
    amount: round2(overtimeAmount(date, hours, rate)),
    employee: toEmployeeCard(o.employee),
  };
};

@Injectable()
export class OvertimeService {
  constructor(private readonly prisma: PrismaService) {}

  async findMonth(month: string, companyId: string) {
    const entries = await this.prisma.overtimeEntry.findMany({
      where: { companyId, date: inMonth(month) },
      include: withEmployee,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });
    return entries.map(toOvertimeView);
  }

  async create(dto: CreateOvertimeDto, companyId: string, userId: string) {
    const { employeeId, hours, reason } = dto;
    const date = parseDay(dto.date);
    if (dto.date > todayIST()) {
      throw new BadRequestException('Overtime cannot be in the future');
    }
    const entry = await this.prisma.$transaction(async (tx) => {
      const [employee] = await lockEmployees(tx, [employeeId], companyId);
      assertOnStaff(employee, dto.date);
      await assertNotPaid(tx, employee, dto.date.slice(0, 7));
      return tx.overtimeEntry.create({
        data: {
          employeeId,
          date,
          hours,
          reason,
          companyId,
          createdById: userId,
        },
        include: withEmployee,
      });
    });
    return toOvertimeView(entry);
  }

  async setStatus(id: string, status: OvertimeStatus, companyId: string) {
    const found = await this.prisma.overtimeEntry.findFirst({
      where: { id, companyId },
      select: { employeeId: true, date: true },
    });
    if (!found) throw new NotFoundException('Overtime entry not found');

    const entry = await this.prisma.$transaction(async (tx) => {
      const [employee] = await lockEmployees(tx, [found.employeeId], companyId);
      const { status: before } = await tx.overtimeEntry.findUniqueOrThrow({
        where: { id },
      });
      // On the payslip already, or approved too late to get on it: undo the payment first
      if (before === OvertimeStatus.PAID || status === OvertimeStatus.APPROVED)
        await assertNotPaid(tx, employee, dateToDay(found.date).slice(0, 7));
      return tx.overtimeEntry.update({
        where: { id },
        data: { status },
        include: withEmployee,
      });
    });
    return toOvertimeView(entry);
  }
}

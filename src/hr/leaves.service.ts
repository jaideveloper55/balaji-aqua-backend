import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AttendanceStatus,
  LeaveRequest,
  LeaveStatus,
  LeaveType,
  Prisma,
} from '@prisma/client';
import { daysBetween } from '../dashboard/sales-trend-buckets';
import { dateToDay, dayToDate } from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { parseDay } from '../production/production.mapper';
import { workingDaysIn } from './attendance-math';
import { CreateLeaveDto } from './dto/leave.dto';
import { toEmployeeCard } from './employee.mapper';
import { assertOnStaff, lockEmployees, Tx } from './hr-shared';
import { fullDate, shortDate } from './hr-text';

const MAX_DECIDED = 300; // in the list; waiting ones always show
const MAX_DAYS = 366;

const withEmployee = { employee: true } satisfies Prisma.LeaveRequestInclude;
type LeaveRow = Prisma.LeaveRequestGetPayload<{ include: typeof withEmployee }>;

/** Days off are not counted: Sundays and holidays inside a leave are free. */
const workingDays = (leave: Pick<LeaveRequest, 'fromDate' | 'toDate'>) =>
  workingDaysIn(dateToDay(leave.fromDate), dateToDay(leave.toDate));

/** DB row -> the frontend's `LeaveRequest`, with the worker. */
const toLeaveView = (l: LeaveRow) => ({
  id: l.id,
  employeeId: l.employeeId,
  type: l.type.toLowerCase(),
  from: dateToDay(l.fromDate),
  to: dateToDay(l.toDate),
  days: workingDays(l).length,
  reason: l.reason,
  status: l.status.toLowerCase(),
  usedDays: l.usedDays,
  employee: {
    ...toEmployeeCard(l.employee),
    leaveBalance: l.employee.leaveBalance,
  },
});

@Injectable()
export class LeavesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Waiting ones first, then the newest. */
  async findAll(companyId: string) {
    const list = (
      status: Prisma.LeaveRequestWhereInput['status'],
      take?: number,
    ) =>
      this.prisma.leaveRequest.findMany({
        where: { companyId, status },
        include: withEmployee,
        orderBy: { fromDate: 'desc' },
        take,
      });
    const [waiting, decided] = await Promise.all([
      list(LeaveStatus.PENDING),
      list({ not: LeaveStatus.PENDING }, MAX_DECIDED),
    ]);
    return [...waiting, ...decided].map(toLeaveView);
  }

  async create(dto: CreateLeaveDto, companyId: string, userId: string) {
    const { employeeId, type, reason, from, to } = dto;
    const dates = {
      fromDate: parseDay(from, 'from'),
      toDate: parseDay(to, 'to'),
    };
    if (from > to) {
      throw new BadRequestException('The last day is before the first day');
    }
    if (daysBetween(from, to) > MAX_DAYS) {
      throw new BadRequestException('One leave can be a year at most');
    }
    if (workingDays(dates).length === 0) {
      throw new BadRequestException('These are all days off already');
    }
    const leave = await this.prisma.$transaction(async (tx) => {
      const [employee] = await lockEmployees(tx, [employeeId], companyId);
      assertOnStaff(employee, from);
      assertOnStaff(employee, to);
      await this.assertNoOther(tx, { employeeId, ...dates });
      return tx.leaveRequest.create({
        data: {
          employeeId,
          type,
          reason,
          ...dates,
          companyId,
          createdById: userId,
        },
        include: withEmployee,
      });
    });
    return toLeaveView(leave);
  }

  /** Approving marks the days in Attendance and takes them from the balance. Undo gives both back. */
  async setStatus(
    id: string,
    status: LeaveStatus,
    companyId: string,
    userId: string,
  ) {
    const found = await this.prisma.leaveRequest.findFirst({
      where: { id, companyId },
      select: { employeeId: true },
    });
    if (!found) throw new NotFoundException('Leave not found');

    const leave = await this.prisma.$transaction(async (tx) => {
      await lockEmployees(tx, [found.employeeId], companyId);
      // Read under the lock: a second click must not count the days twice
      const before = await tx.leaveRequest.findUniqueOrThrow({
        where: { id },
        include: withEmployee,
      });
      if (before.status === status) return before;
      if (before.status === LeaveStatus.REJECTED) {
        await this.assertNoOther(tx, before); // its days may be taken by now
      }
      if (before.status === LeaveStatus.APPROVED) await this.unmark(tx, before);
      const usedDays =
        status === LeaveStatus.APPROVED
          ? await this.mark(tx, before, userId)
          : 0;
      await tx.employee.update({
        where: { id: before.employeeId },
        data: { leaveBalance: { increment: before.usedDays - usedDays } },
      });
      return tx.leaveRequest.update({
        where: { id },
        data: { status, usedDays },
        include: withEmployee,
      });
    });
    return toLeaveView(leave);
  }

  // ─── INTERNAL ───────────────────────────────────────────────────────────

  /** Shows the leave in Attendance; days they worked stay. Returns the paid days it takes. */
  private async mark(tx: Tx, leave: LeaveRequest, userId: string) {
    const { employeeId, companyId, reason } = leave;
    const dates = workingDays(leave).map(dayToDate);
    await tx.attendanceMark.deleteMany({
      where: {
        employeeId,
        date: { in: dates },
        status: AttendanceStatus.ABSENT,
      },
    });
    const { count } = await tx.attendanceMark.createMany({
      data: dates.map((date) => ({
        employeeId,
        date,
        status: AttendanceStatus.LEAVE,
        note: reason,
        companyId,
        markedById: userId,
      })),
      skipDuplicates: true, // days still marked stay as they are
    });
    return leave.type === LeaveType.UNPAID ? 0 : count;
  }

  private async unmark(tx: Tx, leave: LeaveRequest) {
    await tx.attendanceMark.deleteMany({
      where: {
        employeeId: leave.employeeId,
        date: { in: workingDays(leave).map(dayToDate) },
        status: AttendanceStatus.LEAVE,
      },
    });
  }

  private async assertNoOther(
    tx: Tx,
    leave: Pick<LeaveRequest, 'employeeId' | 'fromDate' | 'toDate'> & {
      id?: string;
    },
  ) {
    const other = await tx.leaveRequest.findFirst({
      where: {
        employeeId: leave.employeeId,
        id: { not: leave.id },
        status: { not: LeaveStatus.REJECTED },
        fromDate: { lte: leave.toDate },
        toDate: { gte: leave.fromDate },
      },
    });
    if (!other) return;
    const [from, to] = [dateToDay(other.fromDate), dateToDay(other.toDate)];
    throw new ConflictException(
      `Already has leave on ${from === to ? '' : `${shortDate(from)} – `}${fullDate(to)}`,
    );
  }
}

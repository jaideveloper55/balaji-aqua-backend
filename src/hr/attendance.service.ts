import { BadRequestException, Injectable } from '@nestjs/common';
import { AttendanceStatus } from '@prisma/client';
import { todayIST } from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { parseDay } from '../production/production.mapper';
import { Mark, marksByDay, summariseMonth } from './attendance-math';
import { MarkDto, SetMarksDto } from './dto/attendance.dto';
import { employmentOf, toEmployeeCard } from './employee.mapper';
import { assertOnStaff, employedIn, inMonth, lockEmployees } from './hr-shared';
import { SHIFT } from './hr.constants';

/** DB row -> the frontend's `AttendanceMark`. */
const toMarkView = ({ status, checkIn, checkOut, note }: Mark) => ({
  status: status.toLowerCase(),
  checkIn,
  checkOut,
  note,
});

@Injectable()
export class AttendanceService {
  constructor(private readonly prisma: PrismaService) {}

  /** Everyone on the staff that month: totals up to today, and each day's mark. */
  async findMonth(month: string, companyId: string) {
    const employees = await this.prisma.employee.findMany({
      where: { companyId, ...employedIn(month) },
      include: {
        marks: { where: { date: inMonth(month) }, orderBy: { date: 'asc' } },
      },
      orderBy: { seq: 'asc' },
    });
    const today = todayIST();
    return {
      month,
      rows: employees.map((e) => {
        const marks = marksByDay(e.marks);
        return {
          employee: toEmployeeCard(e),
          ...summariseMonth(employmentOf(e), marks, month, today),
          marks: Object.fromEntries(
            [...marks].map(([day, mark]) => [day, toMarkView(mark)]),
          ),
        };
      }),
    };
  }

  /** Gives these workers the same mark for one day, or takes it away (`mark: null`). */
  async setMarks(dto: SetMarksDto, companyId: string, userId: string) {
    const { employeeIds, mark, onlyUnmarked } = dto;
    const date = parseDay(dto.date);
    const planned = mark?.status === AttendanceStatus.LEAVE;
    if (mark && !planned && dto.date > todayIST()) {
      throw new BadRequestException(
        'Only leave can be marked for a day still to come',
      );
    }
    const values = mark && toColumns(mark);

    const saved = await this.prisma.$transaction(async (tx) => {
      const employees = await lockEmployees(tx, employeeIds, companyId);
      if (values) employees.forEach((e) => assertOnStaff(e, dto.date));
      if (!values || !onlyUnmarked) {
        await tx.attendanceMark.deleteMany({
          where: { date, employeeId: { in: employeeIds } },
        });
      }
      if (!values) return [];
      return tx.attendanceMark.createManyAndReturn({
        data: employeeIds.map((employeeId) => ({
          employeeId,
          date,
          ...values,
          companyId,
          markedById: userId,
        })),
        skipDuplicates: true, // onlyUnmarked: keeps the marks already there
      });
    });
    // Only what was saved now, so "Undo" after a bulk mark removes exactly these
    return {
      date: dto.date,
      marks: saved.map((m) => ({ employeeId: m.employeeId, ...toMarkView(m) })),
    };
  }
}

/** Only people who came have times. None sent = the usual ones, so one tap on "Present" is enough. */
function toColumns({ status, checkIn, checkOut, note = null }: MarkDto): Mark {
  const halfDay = status === AttendanceStatus.HALF_DAY;
  if (status !== AttendanceStatus.PRESENT && !halfDay) {
    return { status, checkIn: null, checkOut: null, note };
  }
  const start = checkIn ?? SHIFT.start;
  const end = checkOut ?? (halfDay && !checkIn ? SHIFT.halfDayEnd : null);
  if (end && end <= start) {
    throw new BadRequestException('checkOut must be after checkIn');
  }
  return { status, checkIn: start, checkOut: end, note };
}

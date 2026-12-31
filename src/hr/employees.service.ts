import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Employee, Prisma } from '@prisma/client';
import { dayToDate, todayIST } from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { parseDay } from '../production/production.mapper';
import { CreateEmployeeDto, UpdateEmployeeDto } from './dto/employee.dto';
import {
  toEmployeeListView,
  toEmployeeView,
  withLeaveToday,
} from './employee.mapper';
import { lockEmployees, Tx } from './hr-shared';
import { JOBS } from './hr.constants';

@Injectable()
export class EmployeesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Everyone, also those who left: their past pay stays on record. */
  async findAll(companyId: string) {
    const rows = await this.prisma.employee.findMany({
      where: { companyId },
      include: withLeaveToday(),
      orderBy: { seq: 'asc' },
    });
    return rows.map(toEmployeeListView);
  }

  async findOne(id: string, companyId: string) {
    const row = await this.prisma.employee.findFirst({
      where: { id, companyId },
      include: withLeaveToday(),
    });
    if (!row) throw new NotFoundException('Worker not found');
    return toEmployeeView(row);
  }

  async create(dto: CreateEmployeeDto, companyId: string) {
    const { id } = await this.save(dto.phone, companyId, async (tx) => {
      // Adds take turns on the company row, so two workers never get the same code
      await tx.$queryRaw`
        SELECT id FROM companies WHERE id = ${companyId} FOR NO KEY UPDATE`;
      const { _max } = await tx.employee.aggregate({
        where: { companyId },
        _max: { seq: true },
      });
      return tx.employee.create({
        data: {
          ...dto,
          ...converted(dto, dto.job),
          joinedOn: parseDay(dto.joinedOn, 'joinedOn'),
          companyId,
          seq: (_max.seq ?? 0) + 1,
        },
      });
    });
    return this.findOne(id, companyId);
  }

  /** Also marks someone as left (`leftOn`) or brings them back (`leftOn: null`). */
  async update(id: string, dto: UpdateEmployeeDto, companyId: string) {
    await this.save(dto.phone, companyId, async (tx) => {
      const [before] = await lockEmployees(tx, [id], companyId);
      return tx.employee.update({
        where: { id },
        data: {
          ...dto,
          ...converted(dto, dto.job ?? before.job),
          joinedOn: dto.joinedOn
            ? parseDay(dto.joinedOn, 'joinedOn')
            : undefined,
        },
      });
    });
    return this.findOne(id, companyId);
  }

  /** Saves and checks. The unique index refuses a second worker with the same phone. */
  private async save(
    phone: string | undefined,
    companyId: string,
    write: (tx: Tx) => Promise<Employee>,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const saved = await write(tx);
        checkTogether(saved);
        return saved;
      });
    } catch (e) {
      const taken =
        e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
      if (!taken) throw e;
      const other = await this.prisma.employee.findFirst({
        where: { companyId, phone },
        select: { name: true },
      });
      throw new ConflictException(
        `${other?.name ?? 'Another worker'} already has this number`,
      );
    }
  }
}

/** Fields that are saved differently from how they are sent. Left out stays undefined = no change. */
function converted(dto: UpdateEmployeeDto, job: string) {
  const date = (field: 'dob' | 'leftOn' | 'licenceExpiry') => {
    const day = dto[field];
    return day ? parseDay(day, field) : (day as null | undefined);
  };
  return {
    dob: date('dob'),
    leftOn: date('leftOn'),
    licenceExpiry: date('licenceExpiry'),
    // Same as the position's name = not set, so it follows a later change of position
    designation: dto.designation === JOBS[job]?.label ? null : dto.designation,
    vehicle: job === 'driver' ? dto.vehicle : null,
  };
}

/** Rules across fields, checked on the saved row: a change may send only one side. Throwing undoes it. */
function checkTogether(e: Employee) {
  const today = dayToDate(todayIST());
  const fail = (message: string) => {
    throw new BadRequestException(message);
  };
  if (e.bankAccount && !e.ifsc) fail('Add the IFSC code of the bank account');
  if (e.licence && !e.licenceExpiry) fail('Add the date the licence ends');
  if (e.dob && e.dob > today) fail('Date of birth is in the future');
  if (e.leftOn && e.leftOn < e.joinedOn) fail('They joined after this day');
  if (e.leftOn && e.leftOn > today) fail('Last working day is in the future');
}

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AdvanceType, Prisma } from '@prisma/client';
import { dateToDay, todayIST } from '../delivery-orders/delivery-time';
import { PrismaService } from '../prisma/prisma.service';
import { parseDay } from '../production/production.mapper';
import { CreateAdvanceDto, PreviewAdvanceDto } from './dto/salary.dto';
import { toEmployeeCard } from './employee.mapper';
import { assertEmployedIn, assertNotPaid, lockEmployees } from './hr-shared';
import { returned, toPayInput, withPay } from './pay-data';
import { workOutPay } from './pay-math';

const withCuts = {
  employee: true,
  cuts: { select: { amount: true } },
} satisfies Prisma.SalaryAdvanceInclude;
type AdvanceRow = Prisma.SalaryAdvanceGetPayload<{ include: typeof withCuts }>;

/** DB row -> the frontend's `Advance`, with the worker and what came back. */
const toAdvanceView = (a: AdvanceRow) => ({
  id: a.id,
  employeeId: a.employeeId,
  type: a.type.toLowerCase(),
  amount: a.amount,
  monthly: a.monthly,
  startMonth: a.startMonth,
  givenOn: dateToDay(a.givenOn),
  reason: a.reason,
  returned: returned(a),
  owed: a.amount - returned(a),
  employee: toEmployeeCard(a.employee),
});

@Injectable()
export class AdvancesService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(companyId: string, employeeId?: string) {
    const advances = await this.prisma.salaryAdvance.findMany({
      where: { companyId, employeeId },
      include: withCuts,
      orderBy: [{ givenOn: 'desc' }, { createdAt: 'desc' }],
    });
    return advances.map(toAdvanceView);
  }

  /** What a salary advance would do to that month's pay. Saves nothing. */
  async preview(dto: PreviewAdvanceDto, companyId: string) {
    const { employeeId, amount, startMonth } = dto;
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, companyId },
      include: withPay(startMonth),
    });
    if (!employee) throw new NotFoundException('Worker not found');
    assertEmployedIn(employee, startMonth);
    await assertNotPaid(this.prisma, employee, startMonth);

    const input = toPayInput(employee);
    const draft = {
      id: 'draft',
      type: AdvanceType.SALARY,
      monthly: amount,
      owed: amount,
      givenOn: todayIST(),
    };
    const { advanceCuts, net } = workOutPay(
      { ...input, advances: [...input.advances, draft] },
      startMonth,
      todayIST(),
    );
    const cut = advanceCuts.find((c) => c.advanceId === draft.id)?.amount ?? 0;
    return { cut, waits: amount - cut, leftToPay: net };
  }

  async create(dto: CreateAdvanceDto, companyId: string, userId: string) {
    const { employeeId, type, amount, startMonth, reason } = dto;
    const isLoan = type === AdvanceType.LOAN;
    const monthly = isLoan ? dto.monthly : amount; // a salary advance goes back in one cut
    if (!monthly) throw new BadRequestException('Enter the monthly cut');
    if (monthly > amount) {
      throw new BadRequestException('The monthly cut is more than the loan');
    }
    if (isLoan && !reason) throw new BadRequestException('Write the reason');
    const givenOn = parseDay(dto.givenOn, 'givenOn');
    if (dto.givenOn > todayIST()) {
      throw new BadRequestException('givenOn cannot be in the future');
    }
    const advance = await this.prisma.$transaction(async (tx) => {
      const [employee] = await lockEmployees(tx, [employeeId], companyId);
      assertEmployedIn(employee, startMonth);
      await assertNotPaid(tx, employee, startMonth);
      return tx.salaryAdvance.create({
        data: {
          employeeId,
          type,
          amount,
          monthly,
          startMonth,
          givenOn,
          reason,
          companyId,
          createdById: userId,
        },
        include: withCuts,
      });
    });
    return toAdvanceView(advance);
  }

  /** Only for a typing mistake: once a salary returned part of it, it stays. */
  async remove(id: string, companyId: string) {
    const advance = await this.prisma.salaryAdvance.findFirst({
      where: { id, companyId },
      select: { employeeId: true },
    });
    if (!advance) throw new NotFoundException('Advance not found');
    await this.prisma.$transaction(async (tx) => {
      await lockEmployees(tx, [advance.employeeId], companyId);
      if (await tx.salaryAdvanceCut.count({ where: { advanceId: id } })) {
        throw new ConflictException(
          'Part of it is already cut from a salary, so it cannot be deleted',
        );
      }
      await tx.salaryAdvance.deleteMany({ where: { id } });
    });
    return { id };
  }
}

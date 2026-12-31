import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Employee, Prisma } from '@prisma/client';
import { dayToDate, todayIST } from '../delivery-orders/delivery-time';
import { monthRange, onStaff } from './attendance-math';
import { employmentOf } from './employee.mapper';
import { fullDate, monthLabel } from './hr-text';

export type Tx = Prisma.TransactionClient;

export const thisMonth = () => todayIST().slice(0, 7);

/** Filter for a @db.Date column: the whole month. */
export const inMonth = (month: string) => {
  const { from, to } = monthRange(month);
  return { gte: dayToDate(from), lte: dayToDate(to) };
};

/** Workers on the staff for at least one day of the month. */
export const employedIn = (month: string) => {
  const { gte, lte } = inMonth(month);
  return {
    joinedOn: { lte },
    OR: [{ leftOn: null }, { leftOn: { gte } }],
  } satisfies Prisma.EmployeeWhereInput;
};

/**
 * Locks these workers until the transaction ends, so two saves about the same worker take turns:
 * nobody is paid twice and no leave is counted twice. Every HR write that affects pay starts here.
 */
export async function lockEmployees(tx: Tx, ids: string[], companyId: string) {
  // In id order, so two requests can never wait for each other
  await tx.$queryRaw`
    SELECT id FROM employees
    WHERE id IN (${Prisma.join(ids)}) AND "companyId" = ${companyId}
    ORDER BY id FOR UPDATE`;
  const employees = await tx.employee.findMany({
    where: { id: { in: ids }, companyId },
  });
  if (employees.length !== new Set(ids).size) {
    throw new NotFoundException(
      ids.length === 1
        ? 'Worker not found'
        : 'Some workers no longer exist. Refresh the page and try again.',
    );
  }
  return employees;
}

export function assertOnStaff(employee: Employee, day: string) {
  if (!onStaff(employmentOf(employee), day)) {
    throw new BadRequestException(
      `${employee.name} was not on the staff on ${fullDate(day)}`,
    );
  }
}

export function assertEmployedIn(employee: Employee, month: string) {
  const { joinedOn, leftOn } = employmentOf(employee);
  const { from, to } = monthRange(month);
  if (joinedOn > to || (leftOn && leftOn < from)) {
    throw new BadRequestException(
      `${employee.name} was not on the staff in ${monthLabel(month)}`,
    );
  }
}

/** A paid month is closed: its payslip would not pick up the change. */
export async function assertNotPaid(
  tx: Tx,
  employee: Pick<Employee, 'id' | 'name'>,
  month: string,
) {
  const paid = await tx.salaryPayment.count({
    where: { employeeId: employee.id, month },
  });
  if (paid) {
    throw new ConflictException(
      `${employee.name} is already paid for ${monthLabel(month)}. Mark it as not paid first.`,
    );
  }
}

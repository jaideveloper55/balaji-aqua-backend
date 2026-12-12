import { NotFoundException, ValidationPipe } from '@nestjs/common';
import {
  Expense,
  ExpenseStatus,
  PaymentMode,
  Prisma,
  RecurringFrequency,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { ExpensesService } from './expenses.service';

describe('Expense updates', () => {
  const companyId = 'company-1';
  const id = 'expense-1';
  const now = new Date('2026-11-24T11:00:00.000Z');
  const expense: Expense = {
    id,
    companyId,
    expenseNo: 'EXP-2026-001',
    vendorName: 'Akshayaa Traders',
    vendorId: 'vendor-1',
    description: '20261004',
    categoryId: 'category-1',
    categoryName: 'soap oil',
    amount: new Prisma.Decimal(1750),
    gstAmount: new Prisma.Decimal(0),
    paymentMode: PaymentMode.CASH,
    status: ExpenseStatus.PENDING,
    date: new Date('2026-10-04T00:00:00.000Z'),
    notes: null,
    recurringId: null,
    createdById: 'user-1',
    createdAt: now,
    updatedAt: now,
  };

  function setup(existing: Expense | null = expense) {
    const prisma = {
      vendor: {
        findFirst: jest.fn().mockResolvedValue({ id: expense.vendorId }),
      },
      expenseCategory: {
        findFirst: jest.fn().mockResolvedValue({ id: expense.categoryId }),
      },
      expense: {
        findFirst: jest.fn().mockResolvedValue(existing),
        update: jest.fn(
          ({ data }: { data: Prisma.ExpenseUncheckedUpdateInput }) =>
            Promise.resolve({ ...existing, ...data }),
        ),
      },
      recurringExpense: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'schedule-1',
          nextDue: new Date('2026-10-04T00:00:00.000Z'),
          frequency: RecurringFrequency.MONTHLY,
        }),
        update: jest.fn().mockResolvedValue({ id: 'schedule-1' }),
      },
    };
    const service = new ExpensesService(prisma as unknown as PrismaService);
    return { service, prisma };
  }

  it('saves the edit form with Paid status and a date-only input', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const dto = (await pipe.transform(
      {
        vendorName: 'Akshayaa Traders',
        vendorId: 'vendor-1',
        categoryName: 'soap oil',
        categoryId: 'category-1',
        description: '20261004',
        amount: '1750',
        gstAmount: '0',
        paymentMode: 'CASH',
        status: 'PAID',
        date: '2026-10-04',
        notes: '',
      },
      { type: 'body', metatype: UpdateExpenseDto },
    )) as UpdateExpenseDto;
    const { service, prisma } = setup();

    const result = await service.update(companyId, id, dto);

    expect(prisma.expense.update).toHaveBeenCalledWith({
      where: { id },
      data: { ...dto, date: new Date('2026-10-04T00:00:00.000Z') },
    });
    expect(result).toMatchObject({
      status: ExpenseStatus.PAID,
      paymentMode: PaymentMode.CASH,
      date: new Date('2026-10-04T00:00:00.000Z'),
    });
    expect(prisma.recurringExpense.update).not.toHaveBeenCalled();
  });

  it('converts an ISO datetime without changing its instant', async () => {
    const { service, prisma } = setup();
    const date = '2026-10-04T10:15:00+05:30';
    await service.update(companyId, id, { date });
    expect(prisma.expense.update).toHaveBeenCalledWith({
      where: { id },
      data: { date: new Date('2026-10-04T04:45:00.000Z') },
    });
  });

  it('preserves all other fields for a status-only update', async () => {
    const { service, prisma } = setup();
    const result = await service.update(companyId, id, {
      status: ExpenseStatus.PAID,
    });
    expect(prisma.expense.update).toHaveBeenCalledWith({
      where: { id },
      data: { status: ExpenseStatus.PAID },
    });
    expect(result.date).toEqual(expense.date);
    expect(result.amount).toEqual(expense.amount);
  });

  it('does not update an expense outside the current company', async () => {
    const { service, prisma } = setup(null);
    await expect(
      service.update(companyId, id, { status: ExpenseStatus.PAID }),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.expense.findFirst).toHaveBeenCalledWith({
      where: { id, companyId },
    });
    expect(prisma.expense.update).not.toHaveBeenCalled();
    expect(prisma.recurringExpense.update).not.toHaveBeenCalled();
  });

  it('records the edited amount when a recurring expense is paid', async () => {
    const { service, prisma } = setup({
      ...expense,
      recurringId: 'schedule-1',
    });
    await service.update(companyId, id, {
      amount: 1800,
      status: ExpenseStatus.PAID,
      date: '2026-10-04',
    });
    expect(prisma.recurringExpense.update).toHaveBeenCalledWith({
      where: { id: 'schedule-1' },
      data: {
        nextDue: new Date('2026-11-04T00:00:00.000Z'),
        lastPaidAt: expect.any(Date),
        lastPaidAmount: 1800,
      },
    });
  });

  it('does not advance a recurring schedule again when editing a paid expense', async () => {
    const { service, prisma } = setup({
      ...expense,
      status: ExpenseStatus.PAID,
      recurringId: 'schedule-1',
    });
    await service.update(companyId, id, {
      status: ExpenseStatus.PAID,
      notes: 'Receipt attached',
    });
    expect(prisma.recurringExpense.findUnique).not.toHaveBeenCalled();
    expect(prisma.recurringExpense.update).not.toHaveBeenCalled();
  });
});

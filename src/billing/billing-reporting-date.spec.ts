import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/Inventory.service';
import { BillingService } from './billing.service';
import { OutstandingFilterDto } from './dto/billing.dto';

describe('Backdated billing reports', () => {
  const now = new Date('2026-11-24T10:30:00.000Z');
  const billDate = new Date('2026-11-14T00:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('counts the missed sale and its collection on the bill date and excludes both from today', async () => {
    type Range = { gte: Date; lte: Date };
    const matches = (range: Range) =>
      billDate >= range.gte && billDate <= range.lte;
    const prisma = {
      invoice: {
        aggregate: jest.fn(
          ({
            where,
          }: {
            where: { invoiceDate: Range; balanceDue?: unknown };
          }) => {
            const present = matches(where.invoiceDate) && !where.balanceDue;
            return Promise.resolve({
              _count: present ? 1 : 0,
              _sum: { totalAmount: present ? 40 : 0, balanceDue: 0 },
            });
          },
        ),
      },
      payment: {
        groupBy: jest.fn(({ where }: { where: { paymentDate: Range } }) =>
          Promise.resolve(
            matches(where.paymentDate)
              ? [{ paymentMode: 'CASH', _sum: { amount: 40 }, _count: 1 }]
              : [],
          ),
        ),
      },
      customer: { count: jest.fn().mockResolvedValue(0) },
      invoiceItem: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const service = new BillingService(
      prisma as unknown as PrismaService,
      {} as NotificationService,
      {} as InventoryService,
    );
    const historical = await service.getDailySummary('company-1', {
      date: '2026-11-14',
    });
    expect(historical.invoices).toMatchObject({ count: 1, totalBilled: 40 });
    expect(historical.payments).toMatchObject({ CASH: 40, total: 40 });

    const today = await service.getDailySummary('company-1', {
      date: '2026-11-24',
    });
    expect(today.invoices).toMatchObject({ count: 0, totalBilled: 0 });
    expect(today.payments.total).toBe(0);
    expect(prisma.payment.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ createdAt: expect.anything() }),
      }),
    );
  });

  it('uses unpaid bill dates for aging and effective payment dates for outstanding last-paid', async () => {
    const prisma = {
      customer: {
        count: jest.fn().mockResolvedValue(1),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { outstandingBalance: 25 }, _count: 1 }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'customer-1',
            name: 'Ganesh',
            outstandingBalance: 25,
            ledger: [{ entryDate: billDate }],
            invoices: [
              {
                invoiceDate: billDate,
                invoiceNumber: 'INV-20261114-001',
                balanceDue: 25,
              },
            ],
          },
        ]),
      },
    };
    const service = new BillingService(
      prisma as unknown as PrismaService,
      {} as NotificationService,
      {} as InventoryService,
    );
    const result = await service.getOutstanding(
      new OutstandingFilterDto(),
      'company-1',
    );
    expect(result.data[0]).toMatchObject({
      outstandingBalance: 25,
      lastPaid: billDate,
      overdueDays: 10,
      risk: 'MEDIUM',
      oldestUnpaidInvoice: { number: 'INV-20261114-001', date: billDate },
    });
    expect(result.summary.totalOutstanding).toBe(25);
    expect(prisma.customer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          invoices: expect.objectContaining({
            where: expect.objectContaining({ balanceDue: { gt: 0 } }),
          }),
        }),
      }),
    );
  });
});

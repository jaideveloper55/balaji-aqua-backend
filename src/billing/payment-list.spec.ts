import { BillingService } from './billing.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/Inventory.service';

describe('Payments list ordering', () => {
  it('returns complete selected-period card totals separately from Today and includes card payments', async () => {
    const { service, prisma } = setup();
    prisma.payment.groupBy
      .mockResolvedValueOnce([
        { paymentMode: 'CASH', _sum: { amount: 300 }, _count: 101 },
        { paymentMode: 'CARD', _sum: { amount: 50 }, _count: 1 },
      ] as never)
      .mockResolvedValueOnce([
        { paymentMode: 'UPI', _sum: { amount: 20 }, _count: 2 },
      ] as never);
    const result = await service.findAllPayments(
      { dateFrom: '2026-11-14', dateTo: '2026-11-14', paymentMode: 'UPI' },
      'company',
    );
    expect(result.todaySummary).toMatchObject({
      CASH: 300,
      CARD: 50,
      total: 350,
      count: 102,
    });
    expect(result.summary).toMatchObject({
      CASH: 0,
      UPI: 20,
      total: 20,
      count: 2,
    });
    expect(prisma.payment.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company',
          paymentMode: 'UPI',
          paymentDate: {
            gte: new Date('2026-11-13T18:30:00Z'),
            lte: new Date('2026-11-14T18:29:59.999Z'),
          },
        },
      }),
    );
  });

  function setup() {
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `old-${String(index).padStart(2, '0')}`,
      companyId: 'company',
      amount: 300,
      paymentDate: new Date('2026-12-02T00:00:00Z'),
      createdAt: new Date(
        `2026-12-02T10:00:${String(index).padStart(2, '0')}Z`,
      ),
      invoice: {
        invoiceNumber: `INV-${index}`,
        paidAmount: 300,
        eventOrderId: null as string | null,
        _count: { payments: 1 },
      },
      notes: null,
    }));
    rows.push({
      id: 'new-backdated',
      companyId: 'company',
      amount: 300,
      paymentDate: new Date('2026-11-14T00:00:00Z'),
      createdAt: new Date('2026-12-02T11:00:00Z'),
      invoice: {
        invoiceNumber: 'INV-NEW-BACKDATED',
        paidAmount: 300,
        eventOrderId: null,
        _count: { payments: 1 },
      },
      notes: null,
    });
    const prisma = {
      payment: {
        count: jest.fn().mockResolvedValue(rows.length),
        findMany: jest.fn(({ orderBy, skip, take }) =>
          Promise.resolve(
            [...rows]
              .sort((a, b) => {
                for (const clause of Array.isArray(orderBy)
                  ? orderBy
                  : [orderBy]) {
                  const [key, direction] = Object.entries(clause)[0];
                  const av = a[key] instanceof Date ? a[key].getTime() : a[key];
                  const bv = b[key] instanceof Date ? b[key].getTime() : b[key];
                  const difference = av < bv ? -1 : av > bv ? 1 : 0;
                  if (difference)
                    return direction === 'desc' ? -difference : difference;
                }
                return 0;
              })
              .slice(skip, skip + take),
          ),
        ),
        groupBy: jest.fn().mockResolvedValue([]),
      },
    };
    const service = new BillingService(
      prisma as unknown as PrismaService,
      {} as NotificationService,
      {} as InventoryService,
    );
    return { service, prisma, rows };
  }

  it('puts a newly recorded backdated invoice payment on the first page', async () => {
    const { service } = setup();
    const result = await service.findAllPayments({}, 'company');
    expect(result.data[0].id).toBe('new-backdated');
    expect(result.data[0].invoiceLabel).toBe('INV-NEW-BACKDATED');
    expect(result.data[0].paymentDate).toEqual(
      new Date('2026-11-14T00:00:00Z'),
    );
    expect(result.data).toHaveLength(20);
  });

  it('allows sale-total correction only for regular invoices with one receipt and no account allocations', async () => {
    const { service, rows } = setup();
    rows[24].invoice._count.payments = 2;
    rows[23].invoice.eventOrderId = 'event';
    rows[22].invoice.paidAmount = 400;
    const result = await service.findAllPayments({}, 'company');
    expect(result.data[0].canAdjustInvoiceTotal).toBe(true);
    for (const id of ['old-24', 'old-23', 'old-22']) {
      expect(
        result.data.find((row) => row.id === id)!.canAdjustInvoiceTotal,
      ).toBe(false);
    }
  });

  it('orders same-day receipts by creation time and paginates without overlap', async () => {
    const { service, rows } = setup();
    const first = await service.findAllPayments(
      { page: 1, limit: 20 },
      'company',
    );
    const second = await service.findAllPayments(
      { page: 2, limit: 20 },
      'company',
    );
    expect(first.data[1].id).toBe('old-24');
    const ids = [...first.data, ...second.data].map((row) => row.id);
    expect(new Set(ids).size).toBe(rows.length);
    expect(ids).toHaveLength(rows.length);
  });

  it('breaks ties for receipts recorded in the same transaction', async () => {
    const { service, rows } = setup();
    rows.push({ ...rows[25], id: 'new-backdated-z' });
    const result = await service.findAllPayments({}, 'company');
    expect(result.data.slice(0, 2).map((row) => row.id)).toEqual([
      'new-backdated-z',
      'new-backdated',
    ]);
  });

  it('keeps date filters on the effective payment date and scopes the query to the company', async () => {
    const { service, prisma } = setup();
    await service.findAllPayments(
      { dateFrom: '2026-11-14', dateTo: '2026-11-14' },
      'company',
    );
    expect(prisma.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company',
          paymentDate: { gte: expect.any(Date), lte: expect.any(Date) },
        },
      }),
    );
    expect(prisma.payment.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company',
          paymentDate: { gte: expect.any(Date), lte: expect.any(Date) },
        },
      }),
    );
  });
});

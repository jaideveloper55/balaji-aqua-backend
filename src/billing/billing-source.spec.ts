import { BillingService } from './billing.service';

describe('outstanding dues by bill source', () => {
  const bill = (balanceDue: number, orderNo?: string) => ({
    invoiceDate: new Date('2026-12-01'),
    invoiceNumber: 'n',
    balanceDue,
    deliveryOrder: orderNo ? { orderNo } : null,
  });
  // 1000 owed: 100 on a delivery bill, the rest counter bills and opening due
  const prisma = {
    customer: {
      count: jest.fn().mockResolvedValue(1),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { outstandingBalance: 1000 },
        _count: 1,
      }),
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'c1',
          name: 'Test',
          outstandingBalance: 1000,
          ledger: [],
          invoices: [bill(100, 'ORD-0007'), bill(300)],
        },
      ]),
    },
  };
  const service = new BillingService(prisma as any, {} as any, {} as any);

  it.each([
    [undefined, 1000],
    ['DELIVERY', 100],
    ['COUNTER', 900],
  ] as const)('%s shows %d', async (source, due) => {
    const result = await service.getOutstanding({ source }, 'co');
    expect(result.data[0].outstandingBalance).toBe(due);
    expect(result.data[0].accountBalance).toBe(1000);
    expect(result.summary.totalOutstanding).toBe(due);
  });
});

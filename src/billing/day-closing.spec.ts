import { PaymentMode, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/Inventory.service';
import { BillingService } from './billing.service';
import { getDayClosingCustomers } from './day-closing';
import { resolveBillingDateRange } from './billing-date-range';

type TestInvoice = {
  id: string;
  companyId: string;
  customerId: string | null;
  walkInName: string | null;
  invoiceDate: Date;
  totalAmount: number;
  status: string;
  payments: { amount: number; paymentDate: Date }[];
};
type TestPayment = {
  id: string;
  companyId: string;
  customerId: string | null;
  walkInName: string | null;
  amount: number;
  paymentMode: PaymentMode;
  paymentDate: Date;
  invoice: TestInvoice | null;
};
type LedgerRow = {
  companyId: string;
  customerId: string;
  entryDate: Date;
  debitAmount: number;
  creditAmount: number;
};

describe('Customer balances in day closing', () => {
  const date = new Date('2026-11-24T10:00:00.000Z');
  const { start, end } = resolveBillingDateRange({ date: '2026-11-24' });

  function setup({
    paid = 300,
    extra = 0,
    laterPayment = 0,
    laterInvoice = 0,
  } = {}) {
    const invoice: TestInvoice = {
      id: 'invoice-1',
      companyId: 'company-1',
      customerId: 'deva',
      walkInName: null,
      invoiceDate: date,
      totalAmount: 300,
      status: 'PAID',
      payments: [],
    };
    const invoices = [invoice];
    const payments: TestPayment[] = [];
    const ledger: LedgerRow[] = [
      {
        companyId: 'company-1',
        customerId: 'deva',
        entryDate: date,
        debitAmount: 300,
        creditAmount: 0,
      },
    ];
    const addPayment = (
      amount: number,
      paymentDate: Date,
      linkedInvoice: TestInvoice | null,
    ) => {
      payments.push({
        id: `payment-${payments.length}`,
        companyId: 'company-1',
        customerId: 'deva',
        walkInName: null,
        amount,
        paymentMode: PaymentMode.CASH,
        paymentDate,
        invoice: linkedInvoice,
      });
      ledger.push({
        companyId: 'company-1',
        customerId: 'deva',
        entryDate: paymentDate,
        debitAmount: 0,
        creditAmount: amount,
      });
      linkedInvoice?.payments.push({ amount, paymentDate });
    };
    if (paid) addPayment(paid, date, invoice);
    if (extra) addPayment(extra, date, null);
    if (laterPayment)
      addPayment(laterPayment, new Date('2026-11-25T10:00:00.000Z'), invoice);
    if (laterInvoice)
      ledger.push({
        companyId: 'company-1',
        customerId: 'deva',
        entryDate: new Date('2026-11-26T10:00:00.000Z'),
        debitAmount: laterInvoice,
        creditAmount: 0,
      });
    const customers = [
      {
        id: 'deva',
        name: 'deva',
        customerCode: 'CUS-008',
        outstandingBalance:
          1870 + 300 - paid - extra - laterPayment + laterInvoice,
      },
    ];
    type Period = { gte: Date; lte: Date };
    const tx = {
      invoice: {
        findMany: jest.fn(
          ({ where }: { where: { companyId: string; invoiceDate: Period } }) =>
            Promise.resolve(
              invoices.filter(
                (row) =>
                  row.companyId === where.companyId &&
                  row.invoiceDate >= where.invoiceDate.gte &&
                  row.invoiceDate <= where.invoiceDate.lte &&
                  row.status !== 'CANCELLED',
              ),
            ),
        ),
        aggregate: jest
          .fn()
          .mockResolvedValue({
            _count: 1,
            _sum: { totalAmount: 300, balanceDue: 0 },
          }),
      },
      payment: {
        findMany: jest.fn(
          ({ where }: { where: { companyId: string; paymentDate: Period } }) =>
            Promise.resolve(
              payments.filter(
                (row) =>
                  row.companyId === where.companyId &&
                  row.paymentDate >= where.paymentDate.gte &&
                  row.paymentDate <= where.paymentDate.lte,
              ),
            ),
        ),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      customer: {
        findMany: jest.fn().mockResolvedValue(customers),
        count: jest.fn().mockResolvedValue(0),
      },
      customerLedger: {
        groupBy: jest.fn(
          ({
            where,
          }: {
            where: {
              companyId: string;
              customerId: { in: string[] };
              entryDate: { gte?: Date; gt?: Date };
            };
          }) => {
            const groups = new Map<
              string,
              {
                customerId: string;
                _sum: { debitAmount: number; creditAmount: number };
              }
            >();
            for (const row of ledger) {
              if (
                row.companyId !== where.companyId ||
                !where.customerId.in.includes(row.customerId)
              )
                continue;
              if (where.entryDate.gte && row.entryDate < where.entryDate.gte)
                continue;
              if (where.entryDate.gt && row.entryDate <= where.entryDate.gt)
                continue;
              const group = groups.get(row.customerId) ?? {
                customerId: row.customerId,
                _sum: { debitAmount: 0, creditAmount: 0 },
              };
              group._sum.debitAmount += row.debitAmount;
              group._sum.creditAmount += row.creditAmount;
              groups.set(row.customerId, group);
            }
            return Promise.resolve([...groups.values()]);
          },
        ),
      },
      invoiceItem: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    return {
      tx,
      client: tx as unknown as Prisma.TransactionClient,
      invoice,
      invoices,
      payments,
      ledger,
      customers,
    };
  }

  it.each([
    { paid: 300, extra: 0, expected: 1870, credit: 0 },
    { paid: 100, extra: 0, expected: 2070, credit: 200 },
    { paid: 0, extra: 0, expected: 2170, credit: 300 },
    { paid: 300, extra: 1870, expected: 0, credit: 0 },
  ])(
    'carries previous due correctly: $paid paid, $extra toward old dues',
    async ({ paid, extra, expected, credit }) => {
      const { client } = setup({ paid, extra });
      const report = await getDayClosingCustomers(
        client,
        'company-1',
        start,
        end,
      );
      expect(report.customerWiseSales[0]).toMatchObject({
        customerId: 'deva',
        invoiceCount: 1,
        totalBilled: 300,
        totalCollected: paid + extra,
        oldBalance: 1870,
        newBalance: expected,
        creditSales: credit,
        adjustments: 0,
      });
      expect(report.customerTotals).toMatchObject({
        oldBalance: 1870,
        newBalance: expected,
        totalCollected: paid + extra,
      });
    },
  );

  it('reconstructs historical closing dues after subsequent payments and invoices', async () => {
    const { client } = setup({
      paid: 100,
      laterPayment: 200,
      laterInvoice: 50,
    });
    const report = await getDayClosingCustomers(
      client,
      'company-1',
      start,
      end,
    );
    expect(report.customerWiseSales[0]).toMatchObject({
      oldBalance: 1870,
      newBalance: 2070,
      creditSales: 200,
    });
    expect(report.creditSalesCount).toBe(1);
  });

  it('includes payment-only customers and does not count their old invoices as new sales', async () => {
    const { client, invoice, payments, ledger, customers } = setup({ paid: 0 });
    invoice.invoiceDate = new Date('2026-11-20T10:00:00.000Z');
    ledger[0].entryDate = invoice.invoiceDate;
    payments.push({
      id: 'account-payment',
      companyId: 'company-1',
      customerId: 'deva',
      walkInName: null,
      amount: 40,
      paymentMode: PaymentMode.UPI,
      paymentDate: date,
      invoice: null,
    });
    ledger.push({
      companyId: 'company-1',
      customerId: 'deva',
      entryDate: date,
      debitAmount: 0,
      creditAmount: 40,
    });
    customers[0].outstandingBalance = 2130;
    const report = await getDayClosingCustomers(
      client,
      'company-1',
      start,
      end,
    );
    expect(report.customerWiseSales[0]).toMatchObject({
      invoiceCount: 0,
      totalBilled: 0,
      upi: 40,
      oldBalance: 2170,
      newBalance: 2130,
    });
  });

  it('reports non-sale ledger adjustments explicitly instead of silently changing closing due', async () => {
    const { client, ledger, customers } = setup();
    ledger.push({
      companyId: 'company-1',
      customerId: 'deva',
      entryDate: date,
      debitAmount: 0,
      creditAmount: 20,
    });
    customers[0].outstandingBalance -= 20;
    const {
      customerWiseSales: [row],
    } = await getDayClosingCustomers(client, 'company-1', start, end);
    expect(row).toMatchObject({
      oldBalance: 1870,
      newBalance: 1850,
      adjustments: -20,
    });
    expect(
      row.oldBalance + row.totalBilled - row.totalCollected + row.adjustments,
    ).toBe(row.newBalance);
  });

  it('keeps different walk-in invoices with the same name separate', async () => {
    const { client, invoice, invoices, payments } = setup();
    invoice.customerId = null;
    invoice.walkInName = 'Local';
    payments[0].customerId = null;
    invoices.push({
      ...invoice,
      id: 'walk-in-2',
      totalAmount: 100,
      payments: [],
    });
    const report = await getDayClosingCustomers(
      client,
      'company-1',
      start,
      end,
    );
    expect(report.customerWiseSales).toHaveLength(2);
    expect(report.customerTotals).toMatchObject({
      totalBilled: 400,
      totalCollected: 300,
      oldBalance: 0,
      newBalance: 100,
    });
  });

  it('scopes every balance lookup to the current company and involved customers', async () => {
    const { client, tx, ledger } = setup();
    ledger.push({
      companyId: 'company-2',
      customerId: 'deva',
      entryDate: date,
      debitAmount: 99999,
      creditAmount: 0,
    });
    const report = await getDayClosingCustomers(
      client,
      'company-1',
      start,
      end,
    );
    expect(report.customerTotals.oldBalance).toBe(1870);
    expect(tx.customer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId: 'company-1', id: { in: ['deva'] } },
      }),
    );
    for (const [args] of tx.customerLedger.groupBy.mock.calls) {
      expect(args.where).toMatchObject({
        companyId: 'company-1',
        customerId: { in: ['deva'] },
      });
    }
  });

  it('returns empty rows and zero totals when there is no activity', async () => {
    const { client, tx, invoices, payments } = setup();
    invoices.length = 0;
    payments.length = 0;
    const report = await getDayClosingCustomers(
      client,
      'company-1',
      start,
      end,
    );
    expect(report.customerWiseSales).toEqual([]);
    expect(report.customerTotals).toMatchObject({
      oldBalance: 0,
      newBalance: 0,
      totalBilled: 0,
      totalCollected: 0,
    });
    expect(tx.customerLedger.groupBy).not.toHaveBeenCalled();
  });

  it('uses a consistent snapshot and exposes the closing values through the report API service', async () => {
    const { tx } = setup({ paid: 100, laterPayment: 200 });
    const prisma = {
      $transaction: jest.fn((work: (client: typeof tx) => Promise<unknown>) =>
        work(tx),
      ),
    };
    const service = new BillingService(
      prisma as unknown as PrismaService,
      {} as NotificationService,
      {} as InventoryService,
    );
    const report = await service.getDayClosingReport('company-1', {
      date: '2026-11-24',
    });
    expect(report.period).toMatchObject({
      from: '2026-11-24',
      to: '2026-11-24',
      allTime: false,
    });
    expect(report.customerWiseSales[0]).toMatchObject({
      oldBalance: 1870,
      newBalance: 2070,
    });
    expect(report.invoices.totalPending).toBe(200);
    expect(report.creditSales).toBe(200);
    expect(report.payments.total).toBe(100);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 30000,
    });
  });
});

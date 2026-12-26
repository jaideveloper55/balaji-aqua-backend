import { PaymentMode, Prisma } from '@prisma/client';

export interface CustomerClosingRow {
  id: string;
  customerId: string | null;
  customerName: string;
  customerCode: string | null;
  isWalkIn: boolean;
  invoiceCount: number;
  totalBilled: number;
  cash: number;
  upi: number;
  card: number;
  bank: number;
  totalCollected: number;
  creditSales: number;
  oldBalance: number;
  newBalance: number;
  adjustments: number;
  // Delivery orders billed or paid for in this period
  deliveryOrderNos: string[];
}

const round = (value: number) => Number(value.toFixed(2));
const invoiceSelect = {
  id: true,
  customerId: true,
  walkInName: true,
  invoiceDate: true,
  totalAmount: true,
  deliveryOrder: { select: { orderNo: true } },
  payments: {
    where: { paymentMode: { not: PaymentMode.CREDIT } },
    select: { amount: true, paymentDate: true },
  },
} satisfies Prisma.InvoiceSelect;

export async function getDayClosingCustomers(
  tx: Prisma.TransactionClient,
  companyId: string,
  start: Date,
  end: Date,
) {
  const [invoices, payments] = await Promise.all([
    tx.invoice.findMany({
      where: {
        companyId,
        invoiceDate: { gte: start, lte: end },
        status: { not: 'CANCELLED' },
      },
      select: invoiceSelect,
    }),
    tx.payment.findMany({
      where: {
        companyId,
        paymentDate: { gte: start, lte: end },
        paymentMode: { not: PaymentMode.CREDIT },
      },
      select: {
        id: true,
        customerId: true,
        walkInName: true,
        amount: true,
        paymentMode: true,
        invoice: { select: invoiceSelect },
      },
    }),
  ]);

  const customerIds = [
    ...new Set(
      [
        ...invoices.map((invoice) => invoice.customerId),
        ...payments.map(
          (payment) => payment.customerId ?? payment.invoice?.customerId,
        ),
      ].filter((id): id is string => !!id),
    ),
  ];

  // Work backwards from the live account balance. This includes opening dues
  // even when no ledger row existed before the start of the selected day.
  const [customers, fromStart, afterEnd] = customerIds.length
    ? await Promise.all([
        tx.customer.findMany({
          where: { companyId, id: { in: customerIds } },
          select: {
            id: true,
            name: true,
            customerCode: true,
            outstandingBalance: true,
          },
        }),
        tx.customerLedger.groupBy({
          by: ['customerId'],
          where: {
            companyId,
            customerId: { in: customerIds },
            entryDate: { gte: start },
          },
          _sum: { debitAmount: true, creditAmount: true },
        }),
        tx.customerLedger.groupBy({
          by: ['customerId'],
          where: {
            companyId,
            customerId: { in: customerIds },
            entryDate: { gt: end },
          },
          _sum: { debitAmount: true, creditAmount: true },
        }),
      ])
    : [[], [], []];

  const customerMap = new Map(
    customers.map((customer) => [customer.id, customer]),
  );
  const openingChanges = new Map(
    fromStart.map((row) => [
      row.customerId,
      (row._sum.debitAmount ?? 0) - (row._sum.creditAmount ?? 0),
    ]),
  );
  const closingChanges = new Map(
    afterEnd.map((row) => [
      row.customerId,
      (row._sum.debitAmount ?? 0) - (row._sum.creditAmount ?? 0),
    ]),
  );
  const rows = new Map<string, CustomerClosingRow>();
  type ClosingInvoice = Prisma.InvoiceGetPayload<{
    select: typeof invoiceSelect;
  }>;

  const getRow = (
    customerId: string | null,
    invoice: ClosingInvoice | null,
    fallbackName: string | null,
    paymentId?: string,
  ) => {
    const key = customerId ?? `walk-in:${invoice?.id ?? paymentId}`;
    let row = rows.get(key);
    if (!row) {
      const customer = customerId ? customerMap.get(customerId) : undefined;
      let oldBalance = 0;
      let newBalance = 0;
      if (customer) {
        oldBalance =
          customer.outstandingBalance - (openingChanges.get(customer.id) ?? 0);
        newBalance =
          customer.outstandingBalance - (closingChanges.get(customer.id) ?? 0);
      } else if (!customerId && invoice) {
        oldBalance =
          invoice.invoiceDate < start
            ? invoice.totalAmount -
              invoice.payments
                .filter((payment) => payment.paymentDate < start)
                .reduce((sum, payment) => sum + payment.amount, 0)
            : 0;
        newBalance =
          invoice.totalAmount -
          invoice.payments
            .filter((payment) => payment.paymentDate <= end)
            .reduce((sum, payment) => sum + payment.amount, 0);
      }
      row = {
        id: key,
        customerId,
        customerName: customer?.name ?? fallbackName ?? 'Walk-in',
        customerCode: customer?.customerCode ?? null,
        isWalkIn: !customerId,
        invoiceCount: 0,
        totalBilled: 0,
        cash: 0,
        upi: 0,
        card: 0,
        bank: 0,
        totalCollected: 0,
        creditSales: 0,
        oldBalance: round(oldBalance),
        newBalance: round(newBalance),
        adjustments: 0,
        deliveryOrderNos: [],
      };
      rows.set(key, row);
    }
    const orderNo = invoice?.deliveryOrder?.orderNo;
    if (orderNo && !row.deliveryOrderNos.includes(orderNo)) {
      row.deliveryOrderNos.push(orderNo);
    }
    return row;
  };

  let creditSalesCount = 0;
  for (const invoice of invoices) {
    const row = getRow(invoice.customerId, invoice, invoice.walkInName);
    row.invoiceCount++;
    row.totalBilled += invoice.totalAmount;
    const paidByClosing = invoice.payments
      .filter((payment) => payment.paymentDate <= end)
      .reduce((sum, payment) => sum + payment.amount, 0);
    const unpaidAtClosing = Math.max(0, invoice.totalAmount - paidByClosing);
    row.creditSales += unpaidAtClosing;
    if (unpaidAtClosing > 0.01) creditSalesCount++;
  }

  for (const payment of payments) {
    const row = getRow(
      payment.customerId ?? payment.invoice?.customerId ?? null,
      payment.invoice,
      payment.walkInName,
      payment.id,
    );
    row.totalCollected += payment.amount;
    switch (payment.paymentMode) {
      case PaymentMode.CASH:
        row.cash += payment.amount;
        break;
      case PaymentMode.UPI:
        row.upi += payment.amount;
        break;
      case PaymentMode.CARD:
        row.card += payment.amount;
        break;
      case PaymentMode.BANK_TRANSFER:
        row.bank += payment.amount;
        break;
    }
  }

  const customerWiseSales = [...rows.values()]
    .map((row) => ({
      ...row,
      totalBilled: round(row.totalBilled),
      totalCollected: round(row.totalCollected),
      cash: round(row.cash),
      upi: round(row.upi),
      card: round(row.card),
      bank: round(row.bank),
      creditSales: round(row.creditSales),
      adjustments: round(
        row.newBalance - row.oldBalance - row.totalBilled + row.totalCollected,
      ),
    }))
    .sort(
      (a, b) =>
        a.customerName.localeCompare(b.customerName) ||
        a.id.localeCompare(b.id),
    );

  const keys = [
    'invoiceCount',
    'totalBilled',
    'cash',
    'upi',
    'card',
    'bank',
    'totalCollected',
    'creditSales',
    'oldBalance',
    'newBalance',
    'adjustments',
  ] as const;
  const customerTotals = Object.fromEntries(
    keys.map((key) => [
      key,
      round(customerWiseSales.reduce((sum, row) => sum + row[key], 0)),
    ]),
  ) as Record<(typeof keys)[number], number>;
  return { customerWiseSales, customerTotals, creditSalesCount };
}

import { InvoiceStatus, Prisma } from '@prisma/client';

/**
 * Receipts saved before 25 Oct 2026 without an invoice lowered the customer's
 * due but never the invoices, so old bills still look unpaid. This applies the
 * unused part of those receipts to the oldest open bills. The customer's due,
 * ledger and receipts are already right and are never changed here.
 */
export interface RepairInvoice {
  id: string;
  invoiceNumber: string;
  invoiceDate: Date;
  status: InvoiceStatus;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  eventOrderId: string | null;
  payments: { amount: number }[];
}

export interface RepairInput {
  outstandingBalance: number;
  invoices: RepairInvoice[];
  ledger: { debitAmount: number; creditAmount: number }[];
  /** Receipts that are not linked to any invoice. */
  accountPayments: { amount: number }[];
}

export interface InvoiceChange {
  id: string;
  invoiceNumber: string;
  before: Pick<RepairInvoice, 'paidAmount' | 'balanceDue' | 'status'>;
  after: Pick<RepairInvoice, 'paidAmount' | 'balanceDue' | 'status'>;
}

export interface RepairPlan {
  status: 'OK' | 'REPAIR' | 'REVIEW';
  customerDue: number;
  invoiceDue: number;
  /** Receipt money that no invoice shows as paid. */
  unusedReceipts: number;
  changes: InvoiceChange[];
  reason?: string;
}

const cents = (value: number) => Math.round(value * 100);
const sum = <T>(rows: T[], pick: (row: T) => number) =>
  rows.reduce((total, row) => total + cents(pick(row)), 0);

export function planInvoiceDuesRepair(input: RepairInput): RepairPlan {
  const open = input.invoices.filter(
    (i) =>
      (i.status === InvoiceStatus.CONFIRMED ||
        i.status === InvoiceStatus.PARTIAL) &&
      cents(i.balanceDue) > 0,
  );
  const due = cents(input.outstandingBalance);
  const invoiceDue = sum(open, (i) => i.balanceDue);
  // Paid money not explained by an invoice's own receipts came from an
  // on-account receipt, so that part has been used already.
  const used = input.invoices.reduce(
    (total, i) =>
      total +
      Math.max(0, cents(i.paidAmount) - sum(i.payments, (p) => p.amount)),
    0,
  );
  const unused = Math.max(
    0,
    sum(input.accountPayments, (p) => p.amount) - used,
  );
  const plan: RepairPlan = {
    status: 'OK',
    customerDue: due / 100,
    invoiceDue: invoiceDue / 100,
    unusedReceipts: unused / 100,
    changes: [],
  };
  const review = (reason: string): RepairPlan => ({
    ...plan,
    status: 'REVIEW',
    reason,
  });

  // A due above the invoices is normal: it is an unpaid opening balance.
  const gap = invoiceDue - due;
  if (gap <= 0) return plan;
  if (due < 0) return review('The customer due is negative.');

  const opening =
    due -
    sum(input.ledger, (l) => l.debitAmount) +
    sum(input.ledger, (l) => l.creditAmount);
  if (opening < 0) {
    return review(
      `The due is ₹${-opening / 100} lower than the ledger, so the due itself may be wrong.`,
    );
  }
  // Without an opening balance, the ledger is open bills minus unused receipts.
  // Rows left behind by an old deletion break that, so the due needs a person.
  const ledgerDue = due - opening;
  if (ledgerDue !== invoiceDue - unused) {
    return review(
      `The ledger says ₹${ledgerDue / 100}, but bills and receipts say ₹${(invoiceDue - unused) / 100}.`,
    );
  }
  if (gap > unused) {
    return review(
      `Invoices are ₹${gap / 100} above the due, but only ₹${unused / 100} of receipts are unused.`,
    );
  }

  let remaining = gap;
  // Event bills are mirrored in Event Orders and must be settled there.
  const oldestFirst = open
    .filter((i) => !i.eventOrderId)
    .sort(
      (a, b) =>
        a.invoiceDate.getTime() - b.invoiceDate.getTime() ||
        a.invoiceNumber.localeCompare(b.invoiceNumber),
    );
  const changes: InvoiceChange[] = [];
  for (const invoice of oldestFirst) {
    if (remaining <= 0) break;
    if (
      cents(invoice.paidAmount) + cents(invoice.balanceDue) !==
      cents(invoice.totalAmount)
    ) {
      return review(
        `${invoice.invoiceNumber}: paid + balance is not its total.`,
      );
    }
    const applied = Math.min(remaining, cents(invoice.balanceDue));
    const balance = cents(invoice.balanceDue) - applied;
    changes.push({
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      before: {
        paidAmount: invoice.paidAmount,
        balanceDue: invoice.balanceDue,
        status: invoice.status,
      },
      after: {
        paidAmount: (cents(invoice.paidAmount) + applied) / 100,
        balanceDue: balance / 100,
        status: balance === 0 ? InvoiceStatus.PAID : InvoiceStatus.PARTIAL,
      },
    });
    remaining -= applied;
  }
  if (remaining > 0) {
    return review(
      'The difference belongs to an event bill. Settle it in Events.',
    );
  }
  return { ...plan, status: 'REPAIR', changes };
}

/** Reads one customer and, when `apply` is true, saves the repair. */
export async function repairInvoiceDues(
  tx: Prisma.TransactionClient,
  customerId: string,
  apply: boolean,
): Promise<RepairPlan> {
  if (apply) {
    // Block bills and payments for this customer until the repair is saved.
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} FOR UPDATE`;
  }
  const customer = await tx.customer.findUniqueOrThrow({
    where: { id: customerId },
    select: {
      companyId: true,
      outstandingBalance: true,
      ledger: { select: { debitAmount: true, creditAmount: true } },
      payments: { where: { invoiceId: null }, select: { amount: true } },
      invoices: {
        select: {
          id: true,
          invoiceNumber: true,
          invoiceDate: true,
          status: true,
          totalAmount: true,
          paidAmount: true,
          balanceDue: true,
          eventOrderId: true,
          payments: { select: { amount: true } },
        },
      },
    },
  });
  const plan = planInvoiceDuesRepair({
    outstandingBalance: customer.outstandingBalance,
    invoices: customer.invoices,
    ledger: customer.ledger,
    accountPayments: customer.payments,
  });
  if (apply) {
    for (const change of plan.changes) {
      await tx.invoice.update({
        where: { id: change.id, companyId: customer.companyId },
        data: change.after,
      });
    }
  }
  return plan;
}

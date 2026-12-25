import { InvoiceStatus, Prisma } from '@prisma/client';
import { createDatedLedgerEntry } from './customer-ledger';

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
  /** Set only by a checked correction: the due to save and why it moves. */
  correction?: { customerDue: number; adjustment: number };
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

/**
 * For an account a person has checked: every open bill except `keepOpen` was
 * paid by receipts already saved. Marks those bills paid and brings the due back
 * to what the kept bills still owe. Receipts must cover every bill it closes.
 */
export function planCheckedCorrection(
  input: RepairInput,
  keepOpen: string[],
): RepairPlan {
  const base = planInvoiceDuesRepair(input);
  const review = (reason: string): RepairPlan => ({
    ...base,
    status: 'REVIEW',
    changes: [],
    reason,
  });
  const open = input.invoices.filter(
    (i) =>
      (i.status === InvoiceStatus.CONFIRMED ||
        i.status === InvoiceStatus.PARTIAL) &&
      cents(i.balanceDue) > 0,
  );
  const missing = keepOpen.filter(
    (no) => !open.some((i) => i.invoiceNumber === no),
  );
  if (missing.length) {
    return review(`Not an open bill of this customer: ${missing.join(', ')}.`);
  }
  const closing = open.filter((i) => !keepOpen.includes(i.invoiceNumber));
  const eventBill = closing.find((i) => i.eventOrderId);
  if (eventBill) {
    return review(
      `${eventBill.invoiceNumber} is an event bill. Settle it in Events.`,
    );
  }
  const broken = closing.find(
    (i) => cents(i.paidAmount) + cents(i.balanceDue) !== cents(i.totalAmount),
  );
  if (broken) {
    return review(`${broken.invoiceNumber}: paid + balance is not its total.`);
  }
  const closingDue = sum(closing, (i) => i.balanceDue);
  if (closingDue > cents(base.unusedReceipts)) {
    return review(
      `The bills to close need ₹${closingDue / 100}, but only ₹${base.unusedReceipts} of receipts are unused.`,
    );
  }
  const due = cents(input.outstandingBalance);
  const ledgerDue =
    sum(input.ledger, (l) => l.debitAmount) -
    sum(input.ledger, (l) => l.creditAmount);
  if (due !== ledgerDue) {
    return review('The due and the ledger do not agree.');
  }
  const newDue = sum(open, (i) => i.balanceDue) - closingDue;
  if (newDue < due) {
    return review('This would lower the due. Record a payment instead.');
  }
  if (!closing.length && newDue === due) {
    return { ...base, status: 'OK', changes: [], reason: undefined };
  }
  return {
    ...base,
    status: 'REPAIR',
    reason: undefined,
    changes: closing.map((i) => ({
      id: i.id,
      invoiceNumber: i.invoiceNumber,
      before: {
        paidAmount: i.paidAmount,
        balanceDue: i.balanceDue,
        status: i.status,
      },
      after: {
        paidAmount: i.totalAmount,
        balanceDue: 0,
        status: InvoiceStatus.PAID,
      },
    })),
    correction: { customerDue: newDue / 100, adjustment: (newDue - due) / 100 },
  };
}

/**
 * Reads one customer and, when `apply` is true, saves the repair. Passing
 * `keepOpen` asks for a checked correction instead of the automatic repair.
 */
export async function repairInvoiceDues(
  tx: Prisma.TransactionClient,
  customerId: string,
  apply: boolean,
  keepOpen?: string[],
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
  const input: RepairInput = {
    outstandingBalance: customer.outstandingBalance,
    invoices: customer.invoices,
    ledger: customer.ledger,
    accountPayments: customer.payments,
  };
  const plan = keepOpen
    ? planCheckedCorrection(input, keepOpen)
    : planInvoiceDuesRepair(input);
  if (apply) {
    for (const change of plan.changes) {
      await tx.invoice.update({
        where: { id: change.id, companyId: customer.companyId },
        data: change.after,
      });
    }
    if (plan.correction && plan.correction.adjustment > 0) {
      const { customerDue, adjustment } = plan.correction;
      await tx.customer.update({
        where: { id: customerId },
        data: { outstandingBalance: customerDue },
      });
      // A visible entry, so the old rows stay exactly as they were recorded.
      const now = new Date();
      await createDatedLedgerEntry(
        tx,
        {
          customerId,
          companyId: customer.companyId,
          entryType: 'DEBIT_NOTE',
          referenceNo: `ADJ-${now.toISOString().slice(0, 10).replace(/-/g, '')}`,
          description: 'Balance correction: dues missing from the ledger',
          debitAmount: adjustment,
          creditAmount: 0,
          entryDate: now,
        },
        customerDue,
      );
    }
  }
  return plan;
}

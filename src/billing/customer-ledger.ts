import { Prisma } from '@prisma/client';

type DatedLedgerEntry = Omit<
  Prisma.CustomerLedgerUncheckedCreateInput,
  'balance' | 'entryDate'
> & { entryDate: Date };

/** Rebuild after removing or moving entries, preserving unrecorded opening dues. */
export async function rebuildCustomerLedger(
  tx: Prisma.TransactionClient,
  companyId: string,
  customerId: string,
  currentBalance: number,
) {
  const entries = await tx.customerLedger.findMany({
    where: { companyId, customerId },
    orderBy: [{ entryDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  let balance =
    currentBalance -
    entries.reduce((sum, row) => sum + row.debitAmount - row.creditAmount, 0);
  for (const entry of entries) {
    balance = Number(
      (balance + entry.debitAmount - entry.creditAmount).toFixed(2),
    );
    if (entry.balance !== balance) {
      await tx.customerLedger.update({
        where: { id: entry.id },
        data: { balance },
      });
    }
  }
}

/** Includes any opening balance already carried in the customer's live balance. */
export async function getCustomerBalanceAt(
  tx: Prisma.TransactionClient,
  companyId: string,
  customerId: string,
  entryDate: Date,
  currentBalance: number,
): Promise<number> {
  const later = await tx.customerLedger.aggregate({
    where: { companyId, customerId, entryDate: { gt: entryDate } },
    _sum: { debitAmount: true, creditAmount: true },
  });
  return Number(
    (
      currentBalance -
      (later._sum.debitAmount ?? 0) +
      (later._sum.creditAmount ?? 0)
    ).toFixed(2),
  );
}

/**
 * Call after updating the customer in the same transaction (which locks its row).
 * Insert after existing entries on the same date and adjust every later balance.
 * Keep createdAt unchanged so it still records when the entry was entered.
 */
export async function createDatedLedgerEntry(
  tx: Prisma.TransactionClient,
  entry: DatedLedgerEntry,
  currentBalance: number,
) {
  const balance = await getCustomerBalanceAt(
    tx,
    entry.companyId,
    entry.customerId,
    entry.entryDate,
    currentBalance,
  );
  const change = (entry.debitAmount ?? 0) - (entry.creditAmount ?? 0);

  if (change !== 0) {
    await tx.customerLedger.updateMany({
      where: {
        companyId: entry.companyId,
        customerId: entry.customerId,
        entryDate: { gt: entry.entryDate },
      },
      data: { balance: { increment: change } },
    });
  }

  return tx.customerLedger.create({ data: { ...entry, balance } });
}

const COMBINED_EXTRA_PAYMENT = 'Extra payment of ₹';

/**
 * Older checkouts wrote ONE ledger row for an extra payment that was shared over
 * several bills, under the first receipt's number. Editing or deleting one of
 * those receipts then moved the whole amount. Give every receipt its own row.
 * Callers must rebuild the ledger afterwards. Rows that no longer add up to
 * their receipts are left alone.
 */
export async function splitCombinedExtraPayments(
  tx: Prisma.TransactionClient,
  companyId: string,
  customerId: string,
) {
  const rows = await tx.customerLedger.findMany({
    where: {
      companyId,
      customerId,
      entryType: 'PAYMENT',
      description: { startsWith: COMBINED_EXTRA_PAYMENT },
    },
  });
  const serial = (no: string) => Number(no.slice(no.lastIndexOf('-') + 1));
  const cents = (value: number) => Math.round(value * 100);

  for (const row of rows) {
    if (!row.description?.startsWith(COMBINED_EXTRA_PAYMENT)) continue;
    const prefix = row.referenceNo.slice(0, row.referenceNo.lastIndexOf('-') + 1);
    const first = serial(row.referenceNo);
    const receipts = (
      await tx.payment.findMany({
        where: {
          companyId,
          customerId,
          paymentNumber: { startsWith: prefix },
          notes: { startsWith: 'Extra payment' },
        },
        include: { invoice: { select: { invoiceNumber: true } } },
      })
    )
      .filter((p) => serial(p.paymentNumber) >= first)
      .sort((a, b) => serial(a.paymentNumber) - serial(b.paymentNumber));

    const parts: typeof receipts = [];
    let sum = 0;
    for (const receipt of receipts) {
      if (
        sum >= cents(row.creditAmount) ||
        serial(receipt.paymentNumber) !== first + parts.length
      )
        break;
      parts.push(receipt);
      sum += cents(receipt.amount);
    }
    if (parts.length < 2 || sum !== cents(row.creditAmount)) continue;

    for (const [index, part] of parts.entries()) {
      const data = {
        creditAmount: part.amount,
        description: extraPaymentDescription(part.invoice?.invoiceNumber),
      };
      if (index === 0) {
        await tx.customerLedger.update({ where: { id: row.id }, data });
      } else {
        await tx.customerLedger.create({
          data: {
            ...data,
            companyId,
            customerId,
            entryType: 'PAYMENT',
            paymentMode: part.paymentMode,
            referenceNo: part.paymentNumber,
            debitAmount: 0,
            balance: row.balance,
            entryDate: row.entryDate,
            createdAt: row.createdAt,
          },
        });
      }
    }
  }
}

export function extraPaymentDescription(invoiceNumber?: string) {
  return `Extra payment against ${invoiceNumber ?? 'opening balance'}`;
}

/** Checkout saves the bill and its extra payment in one 30 second transaction. */
const CHECKOUT_WINDOW_MS = 30_000;

/**
 * Account dues for reprinting a saved bill, as they stood when it was made.
 * Same shape as checkout's `customerBalance`. Later bills and payments on other
 * bills are left out. Null for walk-ins and bills without a ledger entry.
 */
export async function getReceiptBalance(
  db: Prisma.TransactionClient,
  invoice: {
    companyId: string;
    customerId: string | null;
    invoiceNumber: string;
    invoiceDate: Date;
    totalAmount: number;
    paidAmount: number;
    balanceDue: number;
  },
) {
  const { companyId, customerId } = invoice;
  if (!customerId) return null;

  const entry = await db.customerLedger.findFirst({
    where: {
      companyId,
      customerId,
      entryType: 'INVOICE',
      referenceNo: invoice.invoiceNumber,
    },
  });
  if (!entry) return null;

  // Money taken with this bill for older dues is saved against those older
  // bills, so find it by the checkout it was entered in.
  const extra = await db.customerLedger.aggregate({
    where: {
      companyId,
      customerId,
      entryType: 'PAYMENT',
      description: { startsWith: 'Extra payment' },
      entryDate: entry.entryDate,
      createdAt: {
        gte: entry.createdAt,
        lte: new Date(entry.createdAt.getTime() + CHECKOUT_WINDOW_MS),
      },
    },
    _sum: { creditAmount: true },
  });

  const money = (value: number) => Number(value.toFixed(2));
  const previousOutstanding = money(entry.balance - entry.debitAmount);
  const paidTowardPrevious = money(extra._sum.creditAmount ?? 0);

  return {
    previousOutstanding,
    currentInvoiceAmount: invoice.totalAmount,
    paidForCurrentInvoice: invoice.paidAmount,
    paidTowardPrevious,
    totalReceived: money(invoice.paidAmount + paidTowardPrevious),
    remainingOutstanding: money(
      previousOutstanding + invoice.balanceDue - paidTowardPrevious,
    ),
    effectiveDate: invoice.invoiceDate,
  };
}

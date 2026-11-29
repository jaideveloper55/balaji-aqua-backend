import { Prisma } from '@prisma/client';

type DatedLedgerEntry = Omit<
  Prisma.CustomerLedgerUncheckedCreateInput,
  'balance' | 'entryDate'
> & { entryDate: Date };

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

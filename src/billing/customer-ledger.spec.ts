import { LedgerEntryType, Prisma } from '@prisma/client';
import { createDatedLedgerEntry } from './customer-ledger';

describe('Dated customer ledger', () => {
  const date = new Date('2026-11-14T00:00:00.000Z');
  const laterDate = new Date('2026-11-20T00:00:00.000Z');
  const entry = {
    companyId: 'company-1',
    customerId: 'customer-1',
    referenceNo: 'INV-20261114-001',
    entryType: LedgerEntryType.INVOICE,
    description: 'Missed bill',
    debitAmount: 40,
    creditAmount: 0,
    entryDate: date,
  };

  function setup() {
    // An opening balance of 100, followed by a later invoice and payment.
    const rows = [
      {
        ...entry,
        id: 'later-invoice',
        entryDate: laterDate,
        debitAmount: 30,
        creditAmount: 0,
        balance: 130,
      },
      {
        ...entry,
        id: 'later-payment',
        entryType: LedgerEntryType.PAYMENT,
        entryDate: laterDate,
        debitAmount: 0,
        creditAmount: 10,
        balance: 120,
      },
      {
        ...entry,
        id: 'other-company',
        companyId: 'company-2',
        entryDate: laterDate,
        debitAmount: 999,
        creditAmount: 0,
        balance: 999,
      },
      {
        ...entry,
        id: 'other-customer',
        customerId: 'customer-2',
        entryDate: laterDate,
        debitAmount: 999,
        creditAmount: 0,
        balance: 999,
      },
    ];
    type Where = {
      companyId: string;
      customerId: string;
      entryDate: { gt: Date };
    };
    const matching = (where: Where) =>
      rows.filter(
        (row) =>
          row.companyId === where.companyId &&
          row.customerId === where.customerId &&
          row.entryDate > where.entryDate.gt,
      );
    const tx = {
      customerLedger: {
        aggregate: jest.fn(({ where }: { where: Where }) =>
          Promise.resolve({
            _sum: matching(where).reduce(
              (sum, row) => ({
                debitAmount: sum.debitAmount + row.debitAmount,
                creditAmount: sum.creditAmount + row.creditAmount,
              }),
              { debitAmount: 0, creditAmount: 0 },
            ),
          }),
        ),
        updateMany: jest.fn(
          ({
            where,
            data,
          }: {
            where: Where;
            data: { balance: { increment: number } };
          }) => {
            const selected = matching(where);
            selected.forEach((row) => {
              row.balance += data.balance.increment;
            });
            return Promise.resolve({ count: selected.length });
          },
        ),
        create: jest.fn(
          ({ data }: { data: typeof entry & { balance: number } }) => {
            const row = { ...data, id: `entry-${rows.length}` };
            rows.push(row);
            return Promise.resolve(row);
          },
        ),
      },
    };
    return { tx, rows, client: tx as unknown as Prisma.TransactionClient };
  }

  it('keeps historical and subsequent balances consistent including an opening balance', async () => {
    const { client, rows } = setup();
    const invoice = await createDatedLedgerEntry(client, entry, 160);
    expect(invoice.balance).toBe(140);
    expect(rows.find((row) => row.id === 'later-invoice')!.balance).toBe(170);
    expect(rows.find((row) => row.id === 'later-payment')!.balance).toBe(160);

    const payment = await createDatedLedgerEntry(
      client,
      {
        ...entry,
        entryType: LedgerEntryType.PAYMENT,
        referenceNo: 'PAY-20261114-001',
        debitAmount: 0,
        creditAmount: 40,
      },
      120,
    );
    expect(payment.balance).toBe(100);
    expect(rows.find((row) => row.id === invoice.id)!.balance).toBe(140);
    expect(rows.find((row) => row.id === 'later-invoice')!.balance).toBe(130);
    expect(rows.find((row) => row.id === 'later-payment')!.balance).toBe(120);
    expect(rows.find((row) => row.id === 'other-company')!.balance).toBe(999);
    expect(rows.find((row) => row.id === 'other-customer')!.balance).toBe(999);
  });

  it('keeps partial missed payments as outstanding from their original date', async () => {
    const { client, rows } = setup();
    await createDatedLedgerEntry(client, entry, 160);
    const payment = await createDatedLedgerEntry(
      client,
      {
        ...entry,
        entryType: LedgerEntryType.PAYMENT,
        debitAmount: 0,
        creditAmount: 15,
      },
      145,
    );
    expect(payment.balance).toBe(125);
    expect(rows.find((row) => row.id === 'later-payment')!.balance).toBe(145);
  });

  it('appends an ordinary current entry using the live outstanding balance', async () => {
    const { client, tx } = setup();
    const result = await createDatedLedgerEntry(
      client,
      {
        ...entry,
        entryDate: new Date('2026-11-24T10:00:00.000Z'),
      },
      160,
    );
    expect(result.balance).toBe(160);
    expect(tx.customerLedger.create).toHaveBeenCalledWith({
      data: expect.not.objectContaining({ createdAt: expect.anything() }),
    });
  });
});

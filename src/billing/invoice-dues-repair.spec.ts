import { InvoiceStatus } from '@prisma/client';
import {
  planCheckedCorrection,
  planInvoiceDuesRepair,
  RepairInvoice,
} from './invoice-dues-repair';

describe('Applying old on-account receipts to invoices', () => {
  const invoice = (
    day: number,
    total: number,
    paid: number,
    extra: Partial<RepairInvoice> = {},
  ): RepairInvoice => ({
    id: `i${day}`,
    invoiceNumber: `INV-${day}`,
    invoiceDate: new Date(Date.UTC(2026, 8, day)),
    status:
      paid === 0
        ? InvoiceStatus.CONFIRMED
        : paid < total
          ? InvoiceStatus.PARTIAL
          : InvoiceStatus.PAID,
    totalAmount: total,
    paidAmount: paid,
    balanceDue: total - paid,
    eventOrderId: null,
    payments: paid ? [{ amount: paid }] : [],
    ...extra,
  });
  // Ledger that agrees with the bills, their receipts and on-account receipts.
  const input = (invoices: RepairInvoice[], account: number[], opening = 0) => {
    const debit = invoices.reduce((s, i) => s + i.totalAmount, 0);
    const credit =
      invoices.flatMap((i) => i.payments).reduce((s, p) => s + p.amount, 0) +
      account.reduce((s, a) => s + a, 0);
    return {
      outstandingBalance: opening + debit - credit,
      invoices,
      ledger: [{ debitAmount: debit, creditAmount: credit }],
      accountPayments: account.map((amount) => ({ amount })),
    };
  };

  it('clears the oldest bills first until invoices match the due', () => {
    // Newest bill is listed first, as the 2,130 / 4,048 case was reported.
    const plan = planInvoiceDuesRepair(
      input(
        [invoice(20, 2576, 1600), invoice(5, 2000, 500), invoice(3, 1800, 228)],
        [1918],
      ),
    );
    expect(plan).toMatchObject({
      status: 'REPAIR',
      customerDue: 2130,
      invoiceDue: 4048,
      unusedReceipts: 1918,
    });
    expect(plan.changes.map((c) => [c.invoiceNumber, c.after])).toEqual([
      ['INV-3', { paidAmount: 1800, balanceDue: 0, status: 'PAID' }],
      ['INV-5', { paidAmount: 846, balanceDue: 1154, status: 'PARTIAL' }],
    ]);
  });

  it('changes nothing on a second run', () => {
    const fixed = [invoice(3, 100, 100, { payments: [] }), invoice(5, 50, 0)];
    expect(planInvoiceDuesRepair(input(fixed, [100]))).toMatchObject({
      status: 'OK',
      unusedReceipts: 0,
      changes: [],
    });
  });

  it('leaves an unpaid opening balance alone', () => {
    expect(
      planInvoiceDuesRepair(input([invoice(3, 100, 0)], [], 500)).status,
    ).toBe('OK');
  });

  it('uses only the part of a receipt left after the opening balance', () => {
    const plan = planInvoiceDuesRepair(
      input([invoice(3, 1000, 0)], [700], 500),
    );
    expect(plan.changes[0].after).toMatchObject({
      paidAmount: 200,
      balanceDue: 800,
    });
  });

  it('keeps exact paise', () => {
    const plan = planInvoiceDuesRepair(
      input([invoice(3, 0.3, 0), invoice(4, 10, 0)], [0.1, 0.2]),
    );
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].after).toMatchObject({
      paidAmount: 0.3,
      balanceDue: 0,
    });
  });

  it('does not trust a due that is lower than the ledger', () => {
    const data = input([invoice(3, 1000, 0)], [300]);
    const plan = planInvoiceDuesRepair({ ...data, outstandingBalance: 600 });
    expect(plan).toMatchObject({ status: 'REVIEW', changes: [] });
    expect(plan.reason).toContain('₹100 lower than the ledger');
  });

  it('does not trust a ledger that disagrees with bills and receipts', () => {
    // Due 1,512, ledger 987, bills 1,752 and unused receipts 1,715.
    const plan = planInvoiceDuesRepair({
      ...input([invoice(3, 1752, 0)], [1715]),
      outstandingBalance: 1512,
      ledger: [{ debitAmount: 2702, creditAmount: 1715 }],
    });
    expect(plan).toMatchObject({ status: 'REVIEW', changes: [] });
    expect(plan.reason).toContain('ledger says ₹987');
  });

  it('does not clear a bill without receipts to cover it', () => {
    const plan = planInvoiceDuesRepair({
      ...input([invoice(3, 1000, 0)], []),
      outstandingBalance: 400,
      ledger: [{ debitAmount: 1000, creditAmount: 600 }],
    });
    expect(plan).toMatchObject({ status: 'REVIEW', changes: [] });
  });

  it('leaves event bills for the Events screen', () => {
    const plan = planInvoiceDuesRepair(
      input([invoice(3, 500, 0, { eventOrderId: 'event' })], [200]),
    );
    expect(plan).toMatchObject({ status: 'REVIEW', changes: [] });
  });

  describe('checked correction', () => {
    // Two bills of 2,200 paid by one receipt of 4,400, whose dues later went
    // missing from the ledger, and a newer bill that still owes 1,764.
    const bills = () => [
      invoice(20, 2200, 0),
      invoice(26, 2760, 560),
      invoice(28, 4464, 2700),
    ];
    const account = () => input(bills(), [4400, 4942]);

    it('closes the paid bills and restores the due of the kept bill', () => {
      const plan = planCheckedCorrection(account(), ['INV-28']);
      expect(plan).toMatchObject({
        status: 'REPAIR',
        customerDue: -3178,
        correction: { customerDue: 1764, adjustment: 4942 },
      });
      expect(plan.changes.map((c) => [c.invoiceNumber, c.after])).toEqual([
        ['INV-20', { paidAmount: 2200, balanceDue: 0, status: 'PAID' }],
        ['INV-26', { paidAmount: 2760, balanceDue: 0, status: 'PAID' }],
      ]);
    });

    it('changes nothing on a second run', () => {
      const data = input([invoice(28, 4464, 2700)], []);
      expect(planCheckedCorrection(data, ['INV-28'])).toMatchObject({
        status: 'OK',
        changes: [],
      });
    });

    it('refuses to close bills that receipts do not cover', () => {
      const plan = planCheckedCorrection(input(bills(), [4399]), ['INV-28']);
      expect(plan).toMatchObject({ status: 'REVIEW', changes: [] });
      expect(plan.correction).toBeUndefined();
    });

    it('refuses an unknown bill number, an event bill and a mismatched due', () => {
      expect(planCheckedCorrection(account(), ['INV-99']).status).toBe(
        'REVIEW',
      );
      const event = input([invoice(3, 100, 0, { eventOrderId: 'e' })], [100]);
      expect(planCheckedCorrection(event, []).status).toBe('REVIEW');
      expect(
        planCheckedCorrection({ ...account(), outstandingBalance: 0 }, [
          'INV-28',
        ]).status,
      ).toBe('REVIEW');
    });
  });
});

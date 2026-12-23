import { EventOrdersService } from './event-orders.service';

describe('Event order pricing edits', () => {
  const setup = (overrides = {}) => {
    const existing = {
      id: 'event',
      status: 'CONFIRMED',
      subtotal: 100,
      discount: 0,
      gstEnabled: true,
      gstRate: 5,
      totalAmount: 105,
      advancePaid: 20,
      ...overrides,
    };
    const tx = {
      $queryRaw: jest.fn(),
      eventOrder: {
        findFirst: jest.fn().mockResolvedValue(existing),
        update: jest
          .fn()
          .mockImplementation(({ data }) => Promise.resolve(data)),
      },
      invoice: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      eventOrderPayment: { create: jest.fn() },
      customer: { update: jest.fn() },
      customerLedger: {
        updateMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
    };
    const db = { $transaction: (fn: any) => fn(tx) };
    return { service: new EventOrdersService(db as any, {} as any), tx };
  };

  it('removes GST and preserves received payments when switched off', async () => {
    const { service } = setup();
    await expect(
      service.update('event', { gstEnabled: false }, 'company'),
    ).resolves.toMatchObject({
      cgst: 0,
      sgst: 0,
      totalAmount: 100,
      balanceDue: 80,
      paymentStatus: 'PARTIAL',
      gstEnabled: false,
    });
  });

  it('applies GST to the discounted subtotal when switched on', async () => {
    const { service } = setup({ gstEnabled: false });
    await expect(
      service.update('event', { gstEnabled: true, discount: 20 }, 'company'),
    ).resolves.toMatchObject({
      cgst: 2,
      sgst: 2,
      totalAmount: 84,
      balanceDue: 64,
    });
  });

  it('allows GST removal on a fully paid legacy order without erasing the payment', async () => {
    const { service, tx } = setup({
      subtotal: 10,
      gstRate: 18,
      totalAmount: 11.8,
      advancePaid: 11.8,
    });
    await expect(
      service.update('event', { gstEnabled: false }, 'company'),
    ).resolves.toMatchObject({
      gstEnabled: false,
      cgst: 0,
      sgst: 0,
      totalAmount: 10,
      balanceDue: -1.8,
      paymentStatus: 'PAID',
    });
    expect(tx.eventOrder.update.mock.calls[0][0].data).not.toHaveProperty(
      'advancePaid',
    );
  });

  it('preserves the linked invoice payment and records its overpayment', async () => {
    const { service, tx } = setup({ advancePaid: 105 });
    tx.invoice.findFirst.mockResolvedValue({
      id: 'invoice',
      paidAmount: 105,
      totalAmount: 105,
      status: 'PAID',
      customerId: null,
    });
    await service.update('event', { gstEnabled: false }, 'company');
    expect(tx.invoice.update).toHaveBeenCalledWith({
      where: { id: 'invoice' },
      data: expect.objectContaining({
        totalAmount: 100,
        balanceDue: -5,
        cgst: 0,
        sgst: 0,
        gstEnabled: false,
        status: 'PAID',
      }),
    });
    expect(tx.invoice.update.mock.calls[0][0].data).not.toHaveProperty(
      'paidAmount',
    );
  });

  it('still rejects discounts exceeding the subtotal', async () => {
    const { service, tx } = setup();
    await expect(
      service.update('event', { discount: 101 }, 'company'),
    ).rejects.toThrow('Discount cannot exceed the subtotal');
    expect(tx.eventOrder.update).not.toHaveBeenCalled();
  });

  it('moves the linked customer balance and ledger entry by the price change', async () => {
    const { service, tx } = setup();
    tx.invoice.findFirst.mockResolvedValue({
      id: 'invoice',
      invoiceNumber: 'INV-1',
      paidAmount: 20,
      totalAmount: 105,
      status: 'PARTIAL',
      customerId: 'cust',
    });
    tx.customer.update.mockResolvedValue({ outstandingBalance: 80 });
    await service.update('event', { gstEnabled: false }, 'company');
    expect(tx.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'cust' },
        data: { outstandingBalance: { increment: -5 } },
      }),
    );
    expect(tx.customerLedger.updateMany).toHaveBeenCalledWith({
      where: {
        companyId: 'company',
        customerId: 'cust',
        entryType: 'INVOICE',
        referenceNo: 'INV-1',
      },
      data: { debitAmount: 100, cgst: 0, sgst: 0 },
    });
    expect(tx.customerLedger.findMany).toHaveBeenCalled();
  });

  it('leaves a cancelled invoice untouched', async () => {
    const { service, tx } = setup();
    tx.invoice.findFirst.mockResolvedValue({
      id: 'invoice',
      paidAmount: 0,
      totalAmount: 105,
      status: 'CANCELLED',
      customerId: 'cust',
    });
    await service.update('event', { discount: 10 }, 'company');
    expect(tx.invoice.update).not.toHaveBeenCalled();
    expect(tx.customer.update).not.toHaveBeenCalled();
  });

  it('does not touch pricing or the invoice for non-pricing edits', async () => {
    const { service, tx } = setup();
    await service.update('event', { venueCity: 'Chennai' }, 'company');
    expect(tx.invoice.findFirst).not.toHaveBeenCalled();
    const data = tx.eventOrder.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ venueCity: 'Chennai', gstRate: 5 });
    expect(data).not.toHaveProperty('totalAmount');
  });

  it('checks the payment against the locked, current balance', async () => {
    const { service, tx } = setup({ balanceDue: 85 });
    await expect(
      service.recordPayment(
        'event',
        { amount: 90, paymentMode: 'CASH' } as any,
        'company',
        'user',
      ),
    ).rejects.toThrow('exceeds balance due');
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.eventOrderPayment.create).not.toHaveBeenCalled();
  });
});

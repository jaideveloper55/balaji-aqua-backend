import { EventOrdersService } from './event-orders.service';

describe('Event order pricing edits', () => {
  const setup = (overrides = {}) => {
    const existing = { id: 'event', status: 'CONFIRMED', subtotal: 100,
      discount: 0, gstEnabled: true, gstRate: 5, totalAmount: 105,
      advancePaid: 20, ...overrides };
    const tx = {
      $queryRaw: jest.fn(),
      eventOrder: { findFirst: jest.fn().mockResolvedValue(existing),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve(data)) },
      invoice: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
    };
    const db = { $transaction: (fn: any) => fn(tx) };
    return { service: new EventOrdersService(db as any, {} as any), tx };
  };

  it('removes GST and preserves received payments when switched off', async () => {
    const { service } = setup();
    await expect(service.update('event', { gstEnabled: false }, 'company'))
      .resolves.toMatchObject({ cgst: 0, sgst: 0, totalAmount: 100,
        balanceDue: 80, paymentStatus: 'PARTIAL', gstEnabled: false });
  });

  it('applies GST to the discounted subtotal when switched on', async () => {
    const { service } = setup({ gstEnabled: false });
    await expect(service.update('event', { gstEnabled: true, discount: 20 }, 'company'))
      .resolves.toMatchObject({ cgst: 2, sgst: 2, totalAmount: 84, balanceDue: 64 });
  });

  it('allows GST removal on a fully paid legacy order without erasing the payment', async () => {
    const { service, tx } = setup({ subtotal: 10, gstRate: 18, totalAmount: 11.8, advancePaid: 11.8 });
    await expect(service.update('event', { gstEnabled: false }, 'company'))
      .resolves.toMatchObject({ gstEnabled: false, cgst: 0, sgst: 0,
        totalAmount: 10, balanceDue: -1.8, paymentStatus: 'PAID' });
    expect(tx.eventOrder.update.mock.calls[0][0].data).not.toHaveProperty('advancePaid');
  });

  it('preserves the linked invoice payment and records its overpayment', async () => {
    const { service, tx } = setup({ advancePaid: 105 });
    tx.invoice.findFirst.mockResolvedValue({ id: 'invoice', paidAmount: 105,
      totalAmount: 105, status: 'PAID', customerId: null });
    await service.update('event', { gstEnabled: false }, 'company');
    expect(tx.invoice.update).toHaveBeenCalledWith({ where: { id: 'invoice' },
      data: expect.objectContaining({ totalAmount: 100, balanceDue: -5,
        cgst: 0, sgst: 0, gstEnabled: false, status: 'PAID' }) });
    expect(tx.invoice.update.mock.calls[0][0].data).not.toHaveProperty('paidAmount');
  });

  it('still rejects discounts exceeding the subtotal', async () => {
    const { service, tx } = setup();
    await expect(service.update('event', { discount: 101 }, 'company'))
      .rejects.toThrow('Discount cannot exceed the subtotal');
    expect(tx.eventOrder.update).not.toHaveBeenCalled();
  });
});

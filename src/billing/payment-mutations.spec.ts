import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InvoiceStatus, PaymentMode, Role } from '@prisma/client';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/Inventory.service';
import { RolesGuard } from '../common/guards/roles.guard';

describe('Super Admin payment corrections', () => {
  function setup() {
    const date = new Date('2026-11-28T00:00:00Z');
    const invoice = {
      id: 'invoice',
      companyId: 'company',
      customerId: 'customer',
      paidAmount: 100,
      totalAmount: 300,
      balanceDue: 200,
      status: InvoiceStatus.PARTIAL,
      eventOrderId: null as string | null,
      invoiceNumber: 'INV-001',
      gstEnabled: false,
      gstRate: 18,
      igst: 0,
    };
    const payment = {
      id: 'payment',
      companyId: 'company',
      customerId: 'customer' as string | null,
      invoiceId: 'invoice' as string | null,
      invoice: invoice as typeof invoice | null,
      amount: 100,
      paymentMode: PaymentMode.CASH,
      paymentNumber: 'PAY-001',
      referenceId: null,
      notes: null,
      paymentDate: date,
      createdAt: date,
      createdById: 'owner',
    };
    const entries = [
      { id: 'invoice-entry', debitAmount: 300, creditAmount: 0, balance: 300 },
      { id: 'later-invoice', debitAmount: 50, creditAmount: 0, balance: 250 },
    ];
    const tx = {
      $queryRaw: jest.fn(),
      payment: {
        findFirst: jest.fn().mockResolvedValue(payment),
        update: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ ...payment, ...data }),
          ),
        delete: jest.fn().mockResolvedValue(payment),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 100 } }),
        count: jest.fn().mockResolvedValue(1),
      },
      invoice: {
        findFirst: jest.fn().mockResolvedValue(invoice),
        update: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ ...invoice, ...data }),
          ),
        findMany: jest.fn().mockResolvedValue([invoice]),
      },
      invoiceItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'line',
            quantity: 10,
            unitPrice: 50,
            discount: 0,
            lineTotal: 500,
            taxAmount: 0,
          },
        ]),
        update: jest.fn(),
      },
      customer: {
        findFirst: jest.fn().mockResolvedValue({ outstandingBalance: 250 }),
        update: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            outstandingBalance: 250 - data.outstandingBalance.decrement,
          }),
        ),
      },
      customerLedger: {
        updateMany: jest.fn(),
        deleteMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue(entries),
        update: jest.fn(),
      },
      eventOrder: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'event',
          status: 'CONFIRMED',
          advancePaid: 100,
          totalAmount: 300,
        }),
        update: jest.fn(),
      },
      eventOrderPayment: {
        findMany: jest.fn().mockResolvedValue([{ id: 'event-payment' }]),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    const prisma = {
      payment: tx.payment,
      $transaction: jest.fn().mockImplementation((fn) => fn(tx)),
    };
    const service = new BillingService(
      prisma as unknown as PrismaService,
      {} as NotificationService,
      {} as InventoryService,
    );
    return { service, tx, payment, invoice, entries, date };
  }

  it.each([500, 300])(
    'corrects a 500 invoice and its %s receipt to 300 paid with no balance',
    async (oldPayment) => {
      const { service, tx, payment, invoice } = setup();
      invoice.totalAmount = 500;
      invoice.paidAmount = oldPayment;
      invoice.balanceDue = 500 - oldPayment;
      payment.amount = oldPayment;
      const result = await service.updatePayment(
        'payment',
        { amount: 300, adjustInvoiceTotal: true },
        'company',
      );
      expect(result).toMatchObject({
        payment: { amount: 300 },
        invoice: {
          totalAmount: 300,
          subtotal: 300,
          paidAmount: 300,
          balanceDue: 0,
          status: InvoiceStatus.PAID,
        },
      });
      expect(tx.invoiceItem.update).toHaveBeenCalledWith({
        where: { id: 'line' },
        data: { unitPrice: 30, discount: 0, lineTotal: 300, taxAmount: 0 },
      });
      expect(tx.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer' },
        data: { outstandingBalance: { decrement: 500 - oldPayment } },
      });
      expect(tx.customerLedger.updateMany).toHaveBeenCalledWith({
        where: {
          companyId: 'company',
          customerId: 'customer',
          entryType: 'INVOICE',
          referenceNo: 'INV-001',
        },
        data: { debitAmount: 300, cgst: 0, sgst: 0, igst: 0 },
      });
    },
  );

  it('recalculates GST and invoice lines when correcting a taxable sale', async () => {
    const { service, tx, invoice } = setup();
    invoice.gstEnabled = true;
    const result = await service.updatePayment(
      'payment',
      { amount: 118, adjustInvoiceTotal: true },
      'company',
    );
    expect(result).toMatchObject({
      invoice: { subtotal: 100, cgst: 9, sgst: 9, igst: 0, totalAmount: 118 },
    });
    expect(tx.invoiceItem.update).toHaveBeenCalledWith({
      where: { id: 'line' },
      data: { unitPrice: 10, discount: 0, taxAmount: 18, lineTotal: 118 },
    });
  });

  it('keeps invoice line totals exact when distributing a tiny amount across lines', async () => {
    const { service, tx } = setup();
    tx.invoiceItem.findMany.mockResolvedValue(
      Array.from({ length: 4 }, (_, index) => ({
        id: `line-${index}`,
        quantity: 1,
        unitPrice: 1,
        discount: 0,
        lineTotal: 1,
        taxAmount: 0,
      })),
    );
    await service.updatePayment(
      'payment',
      { amount: 0.02, adjustInvoiceTotal: true },
      'company',
    );
    const amounts = tx.invoiceItem.update.mock.calls.map(
      ([args]) => args.data.lineTotal,
    );
    expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(0.02);
    expect(amounts.every((amount) => amount >= 0)).toBe(true);
  });

  it('rejects sale-total correction when there are multiple receipts', async () => {
    const { service, tx } = setup();
    tx.payment.count.mockResolvedValue(2);
    await expect(
      service.updatePayment(
        'payment',
        { amount: 300, adjustInvoiceTotal: true },
        'company',
      ),
    ).rejects.toThrow('one receipt');
    expect(tx.invoiceItem.update).not.toHaveBeenCalled();
    expect(tx.payment.update).not.toHaveBeenCalled();
  });

  it.each(['updatePayment', 'deletePayment'] as const)(
    'restricts %s to SUPER_ADMIN even if another role has billing access',
    (method) => {
      const guard = new RolesGuard(new Reflector());
      const context = (role: Role) =>
        ({
          getHandler: () => BillingController.prototype[method],
          getClass: () => BillingController,
          switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
        }) as unknown as ExecutionContext;
      expect(guard.canActivate(context(Role.SUPER_ADMIN))).toBe(true);
      for (const role of [Role.ADMIN, Role.STAFF, Role.DELIVERY_BOY]) {
        expect(() => guard.canActivate(context(role))).toThrow(
          ForbiddenException,
        );
      }
    },
  );

  it('deletes the entire linked invoice through the shared sale deletion path', async () => {
    const { service, tx } = setup();
    const removeInvoice = jest
      .spyOn(service, 'deleteInvoice')
      .mockResolvedValue({
        success: true,
        message: 'Deleted',
        restoredItems: 1,
        refundedPayments: 2,
      });
    const result = await service.deletePayment('payment', 'company', 'owner');
    expect(tx.payment.findFirst).toHaveBeenCalledWith({
      where: { id: 'payment', companyId: 'company' },
      select: { invoiceId: true },
    });
    expect(removeInvoice).toHaveBeenCalledWith('invoice', 'company', 'owner');
    expect(result).toMatchObject({
      invoiceId: 'invoice',
      paymentId: 'payment',
      refundedPayments: 2,
    });
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it('edits receipt amount, mode, reference and date without touching stock', async () => {
    const { service, tx, entries } = setup();
    entries.splice(1, 0, {
      id: 'payment-entry',
      debitAmount: 0,
      creditAmount: 150,
      balance: 200,
    });
    await service.updatePayment(
      'payment',
      {
        amount: 150,
        paymentMode: PaymentMode.UPI,
        referenceId: 'upi-ref',
        paymentDate: '2026-11-29',
      },
      'company',
    );
    expect(tx.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          paidAmount: 150,
          balanceDue: 150,
          status: InvoiceStatus.PARTIAL,
        },
      }),
    );
    expect(tx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: 150,
          paymentMode: PaymentMode.UPI,
          referenceId: 'upi-ref',
          paymentDate: new Date('2026-11-29'),
        }),
      }),
    );
    expect(tx.customerLedger.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          creditAmount: 150,
          paymentMode: PaymentMode.UPI,
          entryDate: new Date('2026-11-29'),
        },
      }),
    );
  });

  it('rejects overpayments before writing any changes', async () => {
    const { service, tx } = setup();
    await expect(
      service.updatePayment('payment', { amount: 301 }, 'company'),
    ).rejects.toThrow('exceeds');
    expect(tx.invoice.update).not.toHaveBeenCalled();
    expect(tx.payment.update).not.toHaveBeenCalled();
  });

  it('returns not found for a missing or other-company receipt', async () => {
    const { service, tx } = setup();
    tx.payment.findFirst.mockResolvedValue(null);
    await expect(
      service.deletePayment('payment', 'other-company', 'owner'),
    ).rejects.toThrow('Payment not found');
    expect(tx.payment.delete).not.toHaveBeenCalled();
  });

  it('reverses account allocation while preserving direct invoice payments', async () => {
    const { service, tx, payment, invoice } = setup();
    payment.invoice = null;
    payment.invoiceId = null;
    invoice.paidAmount = 200;
    invoice.balanceDue = 100;
    await service.deletePayment('payment', 'company', 'owner');
    expect(tx.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          paidAmount: 100,
          balanceDue: 200,
          status: InvoiceStatus.PARTIAL,
        },
      }),
    );
  });

  it('requires Event Orders to remove an event sale and its reservations', async () => {
    const { service, tx, invoice } = setup();
    invoice.eventOrderId = 'event';
    await expect(
      service.deletePayment('payment', 'company', 'owner'),
    ).rejects.toThrow('Delete it from Event Orders');
    expect(tx.eventOrderPayment.delete).not.toHaveBeenCalled();
  });

  it('edits the mirrored event receipt together with its billing receipt', async () => {
    const { service, tx, invoice } = setup();
    invoice.eventOrderId = 'event';
    await service.updatePayment('payment', { amount: 150 }, 'company');
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.invoice.update.mock.invocationCallOrder[0],
    );
    expect(tx.eventOrderPayment.update).toHaveBeenCalledWith({
      where: { id: 'event-payment' },
      data: expect.objectContaining({ amount: 150 }),
    });
    expect(tx.eventOrder.update).toHaveBeenCalledWith({
      where: { id: 'event' },
      data: { advancePaid: 150, balanceDue: 150, paymentStatus: 'PARTIAL' },
    });
  });

  it('refuses an ambiguous event receipt link', async () => {
    const { service, tx, invoice } = setup();
    invoice.eventOrderId = 'event';
    tx.eventOrderPayment.findMany.mockResolvedValue([
      { id: 'one' },
      { id: 'two' },
    ]);
    await expect(
      service.updatePayment('payment', { amount: 150 }, 'company'),
    ).rejects.toThrow('Cannot uniquely link');
    expect(tx.payment.delete).not.toHaveBeenCalled();
    expect(tx.eventOrderPayment.delete).not.toHaveBeenCalled();
  });

  it('also routes walk-in sale deletion through invoice deletion', async () => {
    const { service, tx, payment, invoice } = setup();
    payment.customerId = null;
    invoice.customerId = null as unknown as string;
    const removeInvoice = jest
      .spyOn(service, 'deleteInvoice')
      .mockResolvedValue({
        success: true,
        message: 'Deleted',
        restoredItems: 1,
        refundedPayments: 1,
      });
    await service.deletePayment('payment', 'company', 'owner');
    expect(tx.customer.update).not.toHaveBeenCalled();
    expect(tx.customerLedger.deleteMany).not.toHaveBeenCalled();
    expect(removeInvoice).toHaveBeenCalledWith('invoice', 'company', 'owner');
  });
});

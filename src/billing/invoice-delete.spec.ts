import {
  InvoiceStatus,
  LedgerEntryType,
  Prisma,
  ProductStatus,
} from '@prisma/client';
import { BillingService } from './billing.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/Inventory.service';
import { getDayClosingCustomers } from './day-closing';

describe('Deleting an entire invoice', () => {
  function setup(paid = 100, status: InvoiceStatus = InvoiceStatus.PARTIAL) {
    const date = new Date('2026-12-02T00:00:00Z');
    const invoice = {
      id: 'invoice',
      invoiceNumber: 'INV-001',
      companyId: 'company',
      customerId: 'customer' as string | null,
      eventOrderId: null as string | null,
      totalAmount: 400,
      paidAmount: paid,
      balanceDue: 400 - paid,
      status,
      items: [
        {
          productId: 'product',
          productName: 'Water',
          sku: 'WATER',
          unit: 'PCS',
          quantity: 10,
        },
      ],
      payments: paid ? [{ paymentNumber: 'PAY-001', amount: paid }] : [],
    };
    const row = (
      id: string,
      entryType: LedgerEntryType,
      debitAmount: number,
      creditAmount: number,
      balance: number,
    ) => ({
      id,
      entryType,
      debitAmount,
      creditAmount,
      balance,
      companyId: 'company',
      customerId: 'customer',
      entryDate: date,
    });
    let removedEntries = [row('bill', LedgerEntryType.INVOICE, 400, 0, 450)];
    if (paid)
      removedEntries.push(
        row('receipt', LedgerEntryType.PAYMENT, 0, paid, 450 - paid),
      );
    // An unrelated later sale, plus opening dues of 50, must survive deletion.
    const remainingEntries = [
      row('later-sale', LedgerEntryType.INVOICE, 30, 0, 480 - paid),
    ];
    const product = {
      stock: 0,
      status: ProductStatus.OUT_OF_STOCK as ProductStatus,
    };
    const customer = { outstandingBalance: 480 - paid };
    let deleted = false;
    const tx = {
      invoice: {
        findFirst: jest.fn().mockResolvedValue(invoice),
        delete: jest.fn().mockImplementation(() => {
          deleted = true;
        }),
        findMany: jest
          .fn()
          .mockImplementation(() => Promise.resolve(deleted ? [] : [invoice])),
      },
      payment: {
        findFirst: jest.fn().mockResolvedValue({ invoiceId: 'invoice' }),
        deleteMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      product: {
        update: jest.fn().mockImplementation(({ data }) => {
          if (data.stock) product.stock += data.stock.increment;
          if (data.status) product.status = data.status;
          return Promise.resolve({ ...product });
        }),
      },
      stockMovement: { create: jest.fn() },
      mobileBill: { findUnique: jest.fn().mockResolvedValue(null) },
      customer: {
        update: jest.fn().mockImplementation(({ data }) => {
          customer.outstandingBalance -= data.outstandingBalance.decrement;
          return Promise.resolve({ ...customer });
        }),
      },
      customerLedger: {
        findMany: jest
          .fn()
          .mockImplementation(({ where }) =>
            Promise.resolve(where.OR ? removedEntries : remainingEntries),
          ),
        deleteMany: jest.fn().mockImplementation(() => {
          removedEntries = [];
        }),
        update: jest.fn().mockImplementation(({ where, data }) => {
          Object.assign(
            remainingEntries.find((entry) => entry.id === where.id)!,
            data,
          );
        }),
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
    return {
      service,
      tx,
      invoice,
      customer,
      product,
      removedEntries,
      remainingEntries,
    };
  }

  it.each([0, 100, 400])(
    'removes a sale with %s paid, restores stock, and preserves unrelated dues',
    async (paid) => {
      const { service, tx, product, customer, remainingEntries } = setup(paid);
      const result = paid
        ? await service.deletePayment('payment', 'company', 'owner')
        : await service.deleteInvoice('invoice', 'company', 'owner');
      expect(tx.invoice.findFirst).toHaveBeenCalledWith({
        where: { id: 'invoice', companyId: 'company' },
        include: { items: true, payments: true },
      });
      expect(product).toEqual({ stock: 10, status: ProductStatus.ACTIVE });
      expect(customer.outstandingBalance).toBe(80);
      expect(remainingEntries[0].balance).toBe(80);
      expect(tx.payment.deleteMany).toHaveBeenCalledWith({
        where: { invoiceId: 'invoice', companyId: 'company' },
      });
      expect(tx.invoice.delete).toHaveBeenCalledWith({
        where: { id: 'invoice' },
      });
      expect(tx.customerLedger.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          companyId: 'company',
          customerId: 'customer',
        }),
      });
      expect(tx.stockMovement.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ quantity: 10, balanceAfter: 10 }),
      });
      expect(result).toMatchObject({ refundedPayments: paid ? 1 : 0 });
      const closing = await getDayClosingCustomers(
        tx as unknown as Prisma.TransactionClient,
        'company',
        new Date('2026-12-02'),
        new Date('2026-12-03'),
      );
      expect(closing.customerTotals.totalBilled).toBe(0);
      expect(closing.customerTotals.totalCollected).toBe(0);
    },
  );

  it('does not restore stock twice after cancellation', async () => {
    const { service, tx, product, customer, removedEntries } = setup(
      100,
      InvoiceStatus.CANCELLED,
    );
    product.stock = 10;
    product.status = ProductStatus.ACTIVE;
    customer.outstandingBalance = 80;
    removedEntries.push({
      ...removedEntries[0],
      id: 'cancellation',
      entryType: LedgerEntryType.CREDIT_NOTE,
      debitAmount: 0,
      creditAmount: 300,
      balance: 50,
    });
    const result = await service.deleteInvoice('invoice', 'company', 'owner');
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(product.stock).toBe(10);
    expect(customer.outstandingBalance).toBe(80);
    expect(result.restoredItems).toBe(0);
  });

  it('preserves on-account receipts as customer credit instead of erasing them', async () => {
    const { service, invoice, customer, tx } = setup(100);
    // A separate account receipt paid the remaining 300 on this bill.
    invoice.paidAmount = 400;
    invoice.balanceDue = 0;
    customer.outstandingBalance = 80;
    await service.deleteInvoice('invoice', 'company', 'owner');
    expect(customer.outstandingBalance).toBe(-220);
    const where = tx.customerLedger.deleteMany.mock.calls[0][0].where;
    expect(where.OR[1].referenceNo.in).toEqual(['PAY-001']);
  });

  it.each([ProductStatus.INACTIVE, ProductStatus.ARCHIVED])(
    'preserves product status %s while restoring stock',
    async (status) => {
      const { service, product } = setup();
      product.status = status;
      await service.deleteInvoice('invoice', 'company', 'owner');
      expect(product).toEqual({ stock: 10, status });
    },
  );

  it('handles walk-in invoices without modifying a customer ledger', async () => {
    const { service, invoice, tx, product } = setup();
    invoice.customerId = null;
    await service.deleteInvoice('invoice', 'company', 'owner');
    expect(tx.customer.update).not.toHaveBeenCalled();
    expect(tx.customerLedger.deleteMany).not.toHaveBeenCalled();
    expect(product.stock).toBe(10);
    expect(tx.invoice.delete).toHaveBeenCalled();
  });

  it('rejects event invoices so their stock and reservations are handled by Event Orders', async () => {
    const { service, invoice, tx } = setup();
    invoice.eventOrderId = 'event';
    await expect(
      service.deleteInvoice('invoice', 'company', 'owner'),
    ).rejects.toThrow('Delete it from Event Orders');
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.invoice.delete).not.toHaveBeenCalled();
  });

  it('makes a second delete return not found without restocking again', async () => {
    const { service, tx, product } = setup();
    await service.deleteInvoice('invoice', 'company', 'owner');
    tx.invoice.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.deleteInvoice('invoice', 'company', 'owner'),
    ).rejects.toThrow('Invoice not found');
    expect(product.stock).toBe(10);
  });
});

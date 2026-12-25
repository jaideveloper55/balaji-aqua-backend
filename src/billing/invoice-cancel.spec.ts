import {
  InvoiceStatus,
  MovementSource,
  MovementType,
  ProductStatus,
} from '@prisma/client';
import { BillingService } from './billing.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/Inventory.service';

describe('Cancelling an invoice', () => {
  function setup(status: InvoiceStatus = InvoiceStatus.CONFIRMED) {
    const invoice = {
      id: 'invoice',
      invoiceNumber: 'INV-001',
      companyId: 'company',
      customerId: null,
      eventOrderId: null,
      balanceDue: 400,
      status,
    };
    const items = [
      {
        productId: 'box',
        productName: '300ml',
        sku: '300ML-SKU',
        unit: 'BOX',
        quantity: 10,
      },
      {
        productId: 'can',
        productName: '20L',
        sku: '20L-SKU',
        unit: 'PCS',
        quantity: 3,
      },
    ];
    const products: Record<string, { stock: number; status: ProductStatus }> = {
      box: { stock: 40, status: ProductStatus.ACTIVE },
      can: { stock: 0, status: ProductStatus.OUT_OF_STOCK },
    };
    const tx = {
      $queryRaw: jest.fn(),
      invoice: {
        findFirst: jest.fn().mockResolvedValue(invoice),
        update: jest.fn(),
      },
      invoiceItem: { findMany: jest.fn().mockResolvedValue(items) },
      product: {
        findUniqueOrThrow: jest
          .fn()
          .mockImplementation(({ where }) =>
            Promise.resolve({ ...products[where.id] }),
          ),
        update: jest.fn().mockImplementation(({ where, data }) => {
          Object.assign(products[where.id], data);
          return Promise.resolve({ ...products[where.id] });
        }),
      },
      stockMovement: { create: jest.fn() },
      mobileBill: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const prisma = {
      $transaction: jest.fn().mockImplementation((fn) => fn(tx)),
    };
    const service = new BillingService(
      prisma as unknown as PrismaService,
      {} as NotificationService,
      {} as InventoryService,
    );
    return { service, tx, products };
  }

  it('records a history row for every product it puts back in stock', async () => {
    const { service, tx, products } = setup();
    await service.cancelInvoice('invoice', 'company', 'owner');

    expect(products.box.stock).toBe(50);
    expect(products.can).toEqual({ stock: 3, status: ProductStatus.ACTIVE });
    expect(tx.stockMovement.create).toHaveBeenCalledTimes(2);
    expect(tx.stockMovement.create).toHaveBeenNthCalledWith(1, {
      data: {
        companyId: 'company',
        productId: 'box',
        productName: '300ml',
        sku: '300ML-SKU',
        unit: 'BOX',
        type: MovementType.STOCK_IN,
        source: MovementSource.CUSTOMER_RETURN,
        quantity: 10,
        balanceAfter: 50,
        referenceId: 'INV-001',
        remarks: 'Stock restored from cancelled invoice INV-001',
        createdById: 'owner',
      },
    });
    expect(tx.stockMovement.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        productId: 'can',
        quantity: 3,
        balanceAfter: 3,
      }),
    });
  });

  it('does not restock or record history when already cancelled', async () => {
    const { service, tx, products } = setup(InvoiceStatus.CANCELLED);
    await expect(
      service.cancelInvoice('invoice', 'company', 'owner'),
    ).rejects.toThrow('Invoice already cancelled');
    expect(products.box.stock).toBe(40);
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
  });
});

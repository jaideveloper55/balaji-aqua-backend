import { InvoiceStatus, InvoiceType, PaymentMode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationService } from '../notifications/notification.service';
import { InventoryService } from '../inventory/Inventory.service';
import { BillingService } from './billing.service';
import { CartService } from './cart.service';

describe('Missed bill creation', () => {
  const now = new Date('2026-11-24T10:30:00.000Z');
  const selectedDate = new Date('2026-11-23T00:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function setup(
    customerId: string | null = null,
    discount = 0,
    invoiceAmount = 10,
  ) {
    const product = {
      id: 'product-1',
      name: 'Water',
      sku: 'WATER',
      unit: 'bottle',
      stock: 10,
      reserved: 0,
      status: 'ACTIVE',
    };
    const invoice = {
      id: 'invoice-1',
      invoiceNumber: 'INV-20261123-003',
      invoiceDate: selectedDate,
      createdAt: now,
      totalAmount: invoiceAmount,
      status: InvoiceStatus.CONFIRMED,
    };
    const tx = {
      $queryRaw: jest.fn(),
      invoice: {
        // By id: the bill being paid. Otherwise: the last number used.
        findFirst: jest.fn(({ where }: { where: { id?: string } }) =>
          Promise.resolve(
            where.id
              ? {
                  ...invoice,
                  customerId,
                  paidAmount: 0,
                  balanceDue: invoiceAmount,
                }
              : { invoiceNumber: 'INV-20261123-002' },
          ),
        ),
        create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({ ...invoice, ...data }),
        ),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      product: {
        updateManyAndReturn: jest.fn().mockResolvedValue([product]),
        findMany: jest.fn().mockResolvedValue([product]),
      },
      stockMovement: { create: jest.fn() },
      payment: {
        create: jest.fn().mockResolvedValue({ id: "payment-1" }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      customer: {
        findFirst: jest.fn().mockResolvedValue({ id: customerId }),
        update: jest.fn().mockResolvedValue({ outstandingBalance: 100 }),
        findUnique: jest.fn().mockResolvedValue({ outstandingBalance: 110 }),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ outstandingBalance: 100 }),
      },
      customerLedger: {
        create: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({
          _sum: { debitAmount: 0, creditAmount: 0 },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const prisma = {
      company: { findUniqueOrThrow: jest.fn() },
      customer: { findFirst: jest.fn().mockResolvedValue({ id: customerId }) },
      invoice: {
        findFirst: jest.fn().mockResolvedValue({
          ...invoice,
          customerId,
          paidAmount: 0,
          balanceDue: invoiceAmount,
        }),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([product]),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(product),
      },
      cart: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cart-1',
          customerId,
          invoiceType: customerId ? InvoiceType.SALE : InvoiceType.WALK_IN,
          walkInName: 'Walk-in customer',
          gstEnabled: false,
          gstRate: 18,
          discount,
          totalAmount: invoiceAmount,
          items: [
            {
              productId: 'product-1',
              productName: 'Water',
              quantity: 1,
              unitPrice: invoiceAmount,
            },
          ],
        }),
      },
      payment: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(
        (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
      ),
    };
    const billing = new BillingService(
      prisma as unknown as PrismaService,
      {} as NotificationService,
      {} as InventoryService,
    );
    const cart = new CartService(prisma as unknown as PrismaService, billing);
    const clearCart = jest
      .spyOn(cart, 'clearCart')
      .mockResolvedValue({ message: 'Cart cleared', itemCount: 0 });
    return { tx, prisma, billing, cart, invoice, clearCart };
  }

  it.each([
    ['WATER_PLANT', 18, 5],
    ['BEVERAGE', undefined, 18],
    ['BEVERAGE', 12, 12],
  ] as const)('uses the company GST for %s with requested rate %s', async (type, requested, rate) => {
    const { billing, prisma, tx } = setup();
    prisma.company.findUniqueOrThrow.mockResolvedValue({ type });
    await billing.createInvoice({
      invoiceType: InvoiceType.WALK_IN,
      walkInName: 'Walk-in customer',
      gstEnabled: true,
      gstRate: requested,
      items: [{ productId: 'product-1', quantity: 1, unitPrice: 100 }],
    }, 'company-1', 'user-1');
    expect(tx.invoice.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ gstRate: rate, cgst: rate / 2, sgst: rate / 2, totalAmount: 100 + rate }),
    }));
  });

  it('refuses to bill reserved stock, including a cart reserved after it was filled', async () => {
    const { billing, cart, prisma, tx, clearCart } = setup();
    const product = { id: 'product-1', name: 'Water', stock: 10, reserved: 10 };
    prisma.product.findMany.mockResolvedValue([product]);
    prisma.product.findUnique.mockResolvedValue(product);
    await expect(billing.createInvoice({
      invoiceType: InvoiceType.WALK_IN, walkInName: 'Guest',
      items: [{ productId: product.id, quantity: 1, unitPrice: 10 }],
    }, 'company-1', 'user-1')).rejects.toThrow('Available: 0');
    await expect(cart.checkout({ paymentMode: PaymentMode.CASH }, 'user-1', 'company-1'))
      .rejects.toThrow('Available: 0');
    expect(tx.invoice.create).not.toHaveBeenCalled();
    expect(tx.product.updateManyAndReturn).not.toHaveBeenCalled();
    expect(clearCart).not.toHaveBeenCalled();
  });

  it('saves yesterday on the invoice and numbers it for yesterday in this company', async () => {
    const { billing, tx } = setup();
    await billing.createInvoice(
      {
        invoiceDate: '2026-11-23',
        invoiceType: InvoiceType.WALK_IN,
        walkInName: 'Walk-in customer',
        items: [{ productId: 'product-1', quantity: 1, unitPrice: 10 }],
      },
      'company-1',
      'user-1',
    );

    expect(tx.invoice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company-1',
          invoiceNumber: { startsWith: 'INV-20261123-' },
        },
      }),
    );
    expect(tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceDate: selectedDate,
          invoiceNumber: 'INV-20261123-003',
        }),
      }),
    );
    const savedData = tx.invoice.create.mock.calls[0][0].data;
    expect(savedData).not.toHaveProperty('createdAt');
  });

  it('defaults an ordinary invoice to the actual current timestamp', async () => {
    const { billing, tx } = setup();
    await billing.createInvoice(
      {
        invoiceType: InvoiceType.WALK_IN,
        walkInName: 'Walk-in customer',
        items: [{ productId: 'product-1', quantity: 1, unitPrice: 10 }],
      },
      'company-1',
      'user-1',
    );
    expect(tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceDate: now,
          invoiceNumber: 'INV-20261124-003',
        }),
      }),
    );
  });

  it.each([PaymentMode.CASH, PaymentMode.CREDIT])(
    'checks out a missed bill with %s and returns the selected date',
    async (paymentMode) => {
      const { cart, tx, clearCart, prisma } = setup();
      const result = await cart.checkout(
        { invoiceDate: '2026-11-23', paymentMode },
        'user-1',
        'company-1',
      );
      expect(result.invoice).toMatchObject({
        invoiceDate: selectedDate,
        createdAt: now,
      });
      expect(clearCart).toHaveBeenCalledTimes(1);
      expect(clearCart).toHaveBeenCalledWith('user-1', 'company-1', tx);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      if (paymentMode === PaymentMode.CASH) {
        expect(tx.payment.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            paymentDate: selectedDate,
            paymentNumber: 'PAY-20261123-001',
            amount: 10,
          }),
        });
      } else {
        expect(tx.payment.create).not.toHaveBeenCalled();
      }
    },
  );

  it('uses the selected bill date and sequential numbers for every split', async () => {
    const { cart, tx } = setup();
    await cart.checkout(
      {
        invoiceDate: '2026-11-23',
        payments: [
          { mode: PaymentMode.CASH, amount: 4 },
          { mode: PaymentMode.UPI, amount: 6 },
        ],
      },
      'user-1',
      'company-1',
    );
    expect(tx.payment.create).toHaveBeenCalledTimes(2);
    expect(tx.payment.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        paymentDate: selectedDate,
        paymentNumber: 'PAY-20261123-001',
      }),
    });
    expect(tx.payment.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        paymentDate: selectedDate,
        paymentNumber: 'PAY-20261123-002',
      }),
    });
  });

  it('posts a registered customer credit bill on the bill date', async () => {
    const { cart, tx } = setup('customer-1');
    await cart.checkout(
      { invoiceDate: '2026-11-23', paymentMode: PaymentMode.CREDIT },
      'user-1',
      'company-1',
    );
    expect(tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceDate: selectedDate,
          customerId: 'customer-1',
          invoiceType: InvoiceType.SALE,
        }),
      }),
    );
    expect(tx.customer.update).toHaveBeenCalledWith({
      where: { id: 'customer-1' },
      data: { outstandingBalance: { increment: 10 } },
    });
    expect(tx.customerLedger.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entryType: 'INVOICE',
        debitAmount: 10,
        entryDate: selectedDate,
      }),
    });
  });

  it('uses today when no custom bill date is supplied', async () => {
    const { cart, tx } = setup('customer-1');
    await cart.checkout(
      { paymentMode: PaymentMode.CASH },
      'user-1',
      'company-1',
    );
    expect(tx.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentDate: now,
        paymentNumber: 'PAY-20261124-001',
      }),
    });
    expect(tx.customerLedger.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ entryDate: now, entryType: 'PAYMENT' }),
    });
  });

  it('dates a partial payment and both customer ledger entries to the past bill', async () => {
    const { cart, tx } = setup('customer-1');
    const result = await cart.checkout(
      {
        invoiceDate: '2026-11-14',
        paymentMode: PaymentMode.UPI,
        amountPaid: 4,
      },
      'user-1',
      'company-1',
    );
    const date = new Date('2026-11-14T00:00:00.000Z');
    expect(result.invoice).toMatchObject({
      invoiceDate: date,
      createdAt: now,
      paidAmount: 4,
      balanceDue: 6,
      status: InvoiceStatus.PARTIAL,
    });
    expect(tx.payment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'company-1',
          paymentNumber: { startsWith: 'PAY-20261114-' },
        },
      }),
    );
    expect(tx.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ paymentDate: date, amount: 4 }),
    });
    expect(tx.customerLedger.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        entryType: 'INVOICE',
        entryDate: date,
        debitAmount: 10,
      }),
    });
    expect(tx.customerLedger.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        entryType: 'PAYMENT',
        entryDate: date,
        creditAmount: 4,
      }),
    });
  });

  it('dates extra outstanding and opening-balance collections to the bill date', async () => {
    const { cart, tx } = setup('customer-1');
    tx.invoice.findMany.mockResolvedValueOnce([
      {
        id: 'old-invoice',
        invoiceNumber: 'INV-20261001-001',
        balanceDue: 3,
        paidAmount: 0,
      },
    ]);
    tx.payment.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      paymentNumber: 'PAY-20261123-001',
    });
    await cart.checkout(
      {
        invoiceDate: '2026-11-23',
        paymentMode: PaymentMode.CASH,
        extraPayment: 5,
      },
      'user-1',
      'company-1',
    );
    expect(tx.payment.create).toHaveBeenCalledTimes(3);
    expect(tx.payment.create).toHaveBeenNthCalledWith(2, {
      data: expect.objectContaining({
        paymentDate: selectedDate,
        paymentNumber: 'PAY-20261123-002',
        invoiceId: 'old-invoice',
        amount: 3,
      }),
    });
    expect(tx.payment.create).toHaveBeenNthCalledWith(3, {
      data: expect.objectContaining({
        paymentDate: selectedDate,
        paymentNumber: 'PAY-20261123-003',
        invoiceId: null,
        amount: 2,
      }),
    });
    expect(tx.invoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          invoiceDate: { lte: new Date('2026-11-23T18:29:59.999Z') },
        }),
      }),
    );
    // Each receipt has its own ledger row, matched by its payment number.
    for (const [referenceNo, creditAmount] of [
      ['PAY-20261123-002', 3],
      ['PAY-20261123-003', 2],
    ]) {
      expect(tx.customerLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          entryType: 'PAYMENT',
          referenceNo,
          creditAmount,
          entryDate: selectedDate,
        }),
      });
    }
  });

  it('takes the cart discount off the bill itself, on the bill date', async () => {
    const { cart, tx } = setup('customer-1', 2);
    const result = await cart.checkout(
      {
        invoiceDate: '2026-11-23',
        paymentMode: PaymentMode.CASH,
      },
      'user-1',
      'company-1',
    );
    expect(result.invoice).toMatchObject({
      totalAmount: 8,
      paidAmount: 8,
      balanceDue: 0,
    });
    expect(tx.customerLedger.create).toHaveBeenNthCalledWith(1, {
      data: expect.objectContaining({
        entryType: 'INVOICE',
        debitAmount: 8,
        entryDate: selectedDate,
      }),
    });
    expect(tx.customerLedger.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        companyId: 'company-1',
        customerId: 'customer-1',
        entryDate: { gt: selectedDate },
      },
      data: { balance: { increment: 8 } },
    });
    expect(tx.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 8, paymentDate: selectedDate }),
    });
  });

  it('does not allocate a past extra collection against later invoices or later debt', async () => {
    const { cart, tx } = setup('customer-1');
    tx.customerLedger.aggregate.mockResolvedValue({
      _sum: { debitAmount: 98, creditAmount: 0 },
    });
    await expect(
      cart.checkout(
        {
          invoiceDate: '2026-11-23',
          paymentMode: PaymentMode.CREDIT,
          extraPayment: 5,
        },
        'user-1',
        'company-1',
      ),
    ).rejects.toThrow('exceeds previous outstanding');
    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it.each([undefined, '2026-11-14'])(
    'uses a separately recorded payment date (%s), inheriting its customer from the invoice',
    async (paymentDate) => {
      const { billing, tx } = setup('customer-1');
      const date = paymentDate ? new Date(`${paymentDate}T00:00:00.000Z`) : now;
      await billing.createPayment(
        {
          invoiceId: 'invoice-1',
          amount: 4,
          paymentMode: PaymentMode.CASH,
          paymentDate,
        },
        'company-1',
        'user-1',
      );
      expect(tx.payment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          customerId: 'customer-1',
          paymentDate: date,
        }),
      });
      expect(tx.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-1' },
        data: { outstandingBalance: { decrement: 4 } },
        select: { outstandingBalance: true },
      });
      expect(tx.customerLedger.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          customerId: 'customer-1',
          entryDate: date,
          creditAmount: 4,
        }),
      });
    },
  );

  it('rejects a failed collection inside the checkout transaction without clearing the cart', async () => {
    const { cart, billing, tx, prisma, clearCart } = setup('customer-1');
    const notify = jest.spyOn(billing, 'notifyInvoiceStock');
    tx.payment.create.mockRejectedValueOnce(new Error('Payment failed'));
    await expect(
      cart.checkout(
        {
          invoiceDate: '2026-11-14',
          paymentMode: PaymentMode.CASH,
        },
        'user-1',
        'company-1',
      ),
    ).rejects.toThrow('Payment failed');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.invoice.create).toHaveBeenCalledTimes(1);
    expect(clearCart).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    { amountPaid: 300, extraPayment: 0, remaining: 1870 },
    { amountPaid: 100, extraPayment: 0, remaining: 2070 },
    { amountPaid: 300, extraPayment: 1870, remaining: 0 },
  ])(
    'returns account dues on the receipt: $amountPaid for the bill, $extraPayment for old dues',
    async ({ amountPaid, extraPayment, remaining }) => {
      const { cart, tx } = setup('customer-1', 0, 300);
      tx.customer.findUniqueOrThrow
        .mockResolvedValueOnce({ outstandingBalance: 2170 })
        .mockResolvedValueOnce({ outstandingBalance: 1870 })
        .mockResolvedValueOnce({ outstandingBalance: 0 });
      const result = await cart.checkout(
        { paymentMode: PaymentMode.CASH, amountPaid, extraPayment },
        'user-1',
        'company-1',
      );
      expect(result.customerBalance).toMatchObject({
        previousOutstanding: 1870,
        currentInvoiceAmount: 300,
        paidForCurrentInvoice: amountPaid,
        paidTowardPrevious: extraPayment,
        totalReceived: amountPaid + extraPayment,
        remainingOutstanding: remaining,
      });
      expect(result.invoice.balanceDue).toBe(300 - amountPaid);
      expect(tx.customerLedger.aggregate).toHaveBeenCalledWith({
        where: {
          companyId: 'company-1',
          customerId: 'customer-1',
          entryDate: { gt: new Date('2026-11-24T18:29:59.999Z') },
        },
        _sum: { debitAmount: true, creditAmount: true },
      });
    },
  );

  it.each(['2026-11-25', '2026-02-29'])(
    'rejects %s before any checkout or direct-invoice side effects',
    async (invoiceDate) => {
      const { cart, billing, prisma, tx, clearCart } = setup();
      await expect(
        cart.checkout({ invoiceDate }, 'user-1', 'company-1'),
      ).rejects.toThrow();
      await expect(
        billing.createInvoice(
          {
            invoiceDate,
            invoiceType: InvoiceType.WALK_IN,
            walkInName: 'Walk-in customer',
            items: [{ productId: 'product-1', quantity: 1, unitPrice: 10 }],
          },
          'company-1',
          'user-1',
        ),
      ).rejects.toThrow();
      expect(prisma.cart.findUnique).not.toHaveBeenCalled();
      expect(prisma.product.findMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.invoice.create).not.toHaveBeenCalled();
      expect(clearCart).not.toHaveBeenCalled();
    },
  );
});

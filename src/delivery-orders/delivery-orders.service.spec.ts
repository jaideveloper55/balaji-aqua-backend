/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any */
// Mocks are loosely typed on purpose: only the Prisma calls the service makes are stubbed.
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DeliveryOrdersService, toOrderView } from './delivery-orders.service';
import { nowTimeIST, slotText, todayIST } from './delivery-time';

const TODAY = todayIST();
const office = { sub: 'staff', role: 'STAFF' } as any;
const boy = (sub: string) => ({ sub, role: 'DELIVERY_BOY' }) as any;

const orderRow = (over: Record<string, unknown> = {}) => ({
  id: 'o1',
  seq: 12,
  orderNo: 'ORD-0012',
  status: 'PENDING',
  customerId: 'c1',
  customer: {
    id: 'c1',
    name: 'Anand Apartments',
    phone: '98',
    city: 'Town',
    landmark: 'Lake View',
    routeStops: [],
  },
  routePicked: false,
  route: null,
  assignedToId: 'u1',
  assignedTo: { id: 'u1', firstName: 'Ravi', lastName: 'Kumar' },
  clientRequestId: null,
  createdBy: { id: 'staff', firstName: 'Meena', lastName: 'S' },
  deliveryDate: new Date(`${TODAY}T00:00:00.000Z`),
  slotFrom: null,
  slotTo: null,
  note: null,
  items: [
    {
      productId: 'p20',
      productName: '20L Water Can',
      sku: 'W20',
      unit: 'PCS',
      quantity: 10,
      unitPrice: 28,
    },
    {
      productId: 'p1',
      productName: '1L Bottle Box',
      sku: 'B1',
      unit: 'BOX',
      quantity: 2,
      unitPrice: 120,
    },
  ],
  invoice: null,
  invoiceId: null,
  stockReserved: true,
  cancelReason: null,
  cancelledAt: null,
  deliveredAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});

function setup(
  order = orderRow(),
  stock: Record<string, number> = { p20: 50, p1: 10 },
) {
  const tx = {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn().mockResolvedValue(1),
    deliveryOrder: {
      findFirst: jest.fn().mockResolvedValue(order),
      update: jest
        .fn()
        .mockImplementation(({ data }) =>
          Promise.resolve({ ...order, ...data }),
        ),
      create: jest
        .fn()
        .mockImplementation(({ data }) =>
          Promise.resolve(orderRow({ ...data, items: data.items.create })),
        ),
      aggregate: jest.fn().mockResolvedValue({ _max: { seq: 11 } }),
    },
    product: {
      findMany: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(
          (where.id.in as string[]).map((id) => ({
            id,
            name: id,
            sku: id,
            unit: 'PCS',
            basePrice: 35,
            stock: stock[id] ?? 0,
            reserved: 0,
            status: 'ACTIVE',
          })),
        ),
      ),
    },
    customer: { findFirst: jest.fn().mockResolvedValue({ status: 'ACTIVE' }) },
    customerPricing: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'u1' }) },
  };
  const prisma = { ...tx, $transaction: jest.fn((fn: any) => fn(tx)) };
  const billing = {
    createInvoice: jest
      .fn()
      .mockResolvedValue({ id: 'inv1', invoiceNumber: 'INV-20261217-001' }),
    notifyInvoiceStock: jest.fn(),
  };
  const service = new DeliveryOrdersService(
    prisma as any,
    billing as any,
    { sendToUser: jest.fn() } as any,
  );
  return { service, tx, prisma, billing };
}

describe('DeliveryOrdersService.deliver', () => {
  it('bills the order inside the same transaction at the booked rates', async () => {
    const { service, tx, billing } = setup();

    const view = await service.deliver('o1', {}, 'co', office);

    expect(billing.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        invoiceType: 'SALE',
        customerId: 'c1',
        notes: 'Delivery ORD-0012',
        items: [
          { productId: 'p20', quantity: 10, unitPrice: 28 },
          { productId: 'p1', quantity: 2, unitPrice: 120 },
        ],
      }),
      'co',
      'staff',
      tx, // same tx => stock, ledger and order status commit or roll back together
      'DEL',
    );
    expect(tx.deliveryOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'DELIVERED',
          invoiceId: 'inv1',
          deliveredById: 'staff',
        }),
      }),
    );
    expect(view.status).toBe('DELIVERED');
    expect(billing.notifyInvoiceStock).toHaveBeenCalledWith(
      ['p20', 'p1'],
      'co',
    );
  });

  it('bills what was actually handed over and drops zero lines', async () => {
    const { service, billing } = setup();
    await service.deliver(
      'o1',
      {
        items: [
          { productId: 'p20', quantity: 8 },
          { productId: 'p1', quantity: 0 },
        ],
      },
      'co',
      office,
    );
    expect(billing.createInvoice.mock.calls[0][0].items).toEqual([
      { productId: 'p20', quantity: 8, unitPrice: 28 },
    ]);
  });

  it('refuses when nothing was delivered', async () => {
    const { service, billing } = setup();
    await expect(
      service.deliver(
        'o1',
        {
          items: [
            { productId: 'p20', quantity: 0 },
            { productId: 'p1', quantity: 0 },
          ],
        },
        'co',
        office,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(billing.createInvoice).not.toHaveBeenCalled();
  });

  it('gives a clear stock error before touching billing', async () => {
    const { service, billing } = setup(orderRow(), { p20: 3, p1: 10 });
    await expect(service.deliver('o1', {}, 'co', office)).rejects.toThrow(
      'Not enough stock: p20 (need 10, have 3)',
    );
    expect(billing.createInvoice).not.toHaveBeenCalled();
  });

  it("stops a delivery boy completing someone else's order", async () => {
    const { service } = setup();
    await expect(
      service.deliver('o1', {}, 'co', boy('u2')),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets the assigned delivery boy complete it', async () => {
    const { service, billing } = setup();
    await service.deliver('o1', {}, 'co', boy('u1'));
    expect(billing.createInvoice).toHaveBeenCalled();
  });

  it('cannot bill an order twice', async () => {
    const { service, billing } = setup(orderRow({ status: 'DELIVERED' }));
    await expect(
      service.deliver('o1', {}, 'co', office),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(billing.createInvoice).not.toHaveBeenCalled();
  });
});

describe('DeliveryOrdersService.cancel', () => {
  it('sends delivered orders to Billing to undo', async () => {
    const { service } = setup(
      orderRow({ status: 'DELIVERED', invoice: { invoiceNumber: 'INV-1' } }),
    );
    await expect(
      service.cancel('o1', { reason: 'wrong' }, 'co', 'staff'),
    ).rejects.toThrow(/Cancel the bill in Billing/);
  });

  it('cancels a pending order with the reason', async () => {
    const { service, tx } = setup();
    const view = await service.cancel(
      'o1',
      { reason: ' Closed today ' },
      'co',
      'staff',
    );
    expect(view.status).toBe('CANCELLED');
    expect(tx.deliveryOrder.update.mock.calls[0][0].data.cancelReason).toBe(
      'Closed today',
    );
  });
});

describe('DeliveryOrdersService.create', () => {
  const dto = {
    customerId: 'c1',
    deliveryDate: TODAY,
    items: [{ productId: 'p20', quantity: 5 }],
  };

  it("numbers the order and uses the customer's special rate", async () => {
    const { service, tx } = setup();
    tx.customerPricing.findMany.mockResolvedValue([
      { productId: 'p20', customerPrice: 30 },
    ]);

    const view = await service.create(dto, 'co', 'staff');

    const data = tx.deliveryOrder.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      seq: 12,
      orderNo: 'ORD-0012',
      createdById: 'staff',
    });
    expect(data.items.create[0]).toMatchObject({
      productId: 'p20',
      quantity: 5,
      unitPrice: 30,
    });
    expect(view.orderNo).toBe('ORD-0012');
  });

  it('retries when two orders grab the same number', async () => {
    const { service, tx } = setup();
    const clash = new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'x',
    });
    tx.deliveryOrder.create.mockRejectedValueOnce(clash);

    await service.create(dto, 'co', 'staff');
    expect(tx.deliveryOrder.create).toHaveBeenCalledTimes(2);
  });

  it('returns the first order when the app sends it again', async () => {
    const { service, prisma, tx } = setup();
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(orderRow({ createdById: 'staff' }));
    (prisma.deliveryOrder as any).findUnique = findUnique;
    const sent = { ...dto, clientRequestId: 'r1' };

    await service.create(sent, 'co', 'staff');
    const again = await service.create(sent, 'co', 'staff');

    expect(again.orderNo).toBe('ORD-0012');
    expect(tx.deliveryOrder.create).toHaveBeenCalledTimes(1);
    expect(tx.deliveryOrder.create.mock.calls[0][0].data.clientRequestId).toBe(
      'r1',
    );
    // Someone else's id never shows their order
    await expect(service.create(sent, 'co', 'other')).rejects.toThrow(
      ConflictException,
    );
  });

  it('rejects past dates, half slots and duplicate products', async () => {
    const { service } = setup();
    await expect(
      service.create({ ...dto, deliveryDate: '2020-01-01' }, 'co', 's'),
    ).rejects.toThrow('past');
    await expect(
      service.create({ ...dto, slotFrom: '09:00' }, 'co', 's'),
    ).rejects.toThrow('both slot times');
    await expect(
      service.create({ ...dto, slotFrom: '11:00', slotTo: '09:00' }, 'co', 's'),
    ).rejects.toThrow('end after');
    await expect(
      service.create(
        { ...dto, items: [...dto.items, ...dto.items] },
        'co',
        's',
      ),
    ).rejects.toThrow('only once');
  });
});

/** The reserved-stock SQL calls as [kind, productId, quantity]. */
const stockCalls = (tx: any) =>
  tx.$executeRaw.mock.calls.map(
    ([sql, ...values]: [string[], ...unknown[]]) => [
      sql.join('?').includes('reserved + ') ? 'hold' : 'release',
      values[1],
      values[0],
    ],
  );

describe('stock reservation', () => {
  const dto = {
    customerId: 'c1',
    deliveryDate: TODAY,
    items: [{ productId: 'p20', quantity: 5 }],
  };

  it('holds the booked units when an order is created', async () => {
    const { service, tx } = setup();
    await service.create(dto, 'co', 'staff');
    expect(stockCalls(tx)).toEqual([['hold', 'p20', 5]]);
    expect(tx.deliveryOrder.create.mock.calls[0][0].data.stockReserved).toBe(
      true,
    );
  });

  it('refuses to book more than is available', async () => {
    const { service, tx } = setup(orderRow(), { p20: 3 });
    await expect(service.create(dto, 'co', 'staff')).rejects.toThrow(
      'Not enough stock: p20 (need 5, have 3)',
    );
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.deliveryOrder.create).not.toHaveBeenCalled();
  });

  it('refuses when another order took the units first', async () => {
    const { service, tx } = setup();
    tx.$executeRaw.mockResolvedValueOnce(0);
    await expect(service.create(dto, 'co', 'staff')).rejects.toThrow(
      /just changed/,
    );
    expect(tx.deliveryOrder.create).not.toHaveBeenCalled();
  });

  it('gives the units back when a pending order is cancelled', async () => {
    const { service, tx } = setup();
    await service.cancel('o1', { reason: 'Closed' }, 'co', 'staff');
    expect(stockCalls(tx)).toEqual([
      ['release', 'p20', 10],
      ['release', 'p1', 2],
    ]);
    expect(tx.deliveryOrder.update.mock.calls[0][0].data.stockReserved).toBe(
      false,
    );
  });

  it('does not release stock an older order never held', async () => {
    const { service, tx } = setup(orderRow({ stockReserved: false }));
    await service.cancel('o1', { reason: 'Closed' }, 'co', 'staff');
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('releases the hold before billing takes the stock out', async () => {
    const { service, tx, billing } = setup();
    let releasedBeforeBill = false;
    billing.createInvoice.mockImplementation(() => {
      releasedBeforeBill = tx.$executeRaw.mock.calls.length === 2;
      return Promise.resolve({ id: 'inv1', invoiceNumber: 'INV-1' });
    });
    await service.deliver('o1', {}, 'co', office);
    expect(releasedBeforeBill).toBe(true);
    expect(stockCalls(tx).every(([kind]: string[]) => kind === 'release')).toBe(
      true,
    );
  });

  it('swaps the hold when the quantities are edited', async () => {
    const { service, tx } = setup();
    // The stub returns the saved row; nested `items` writes aren't a row shape
    tx.deliveryOrder.update.mockImplementation(({ data }: any) =>
      Promise.resolve({ ...orderRow(), ...data, items: orderRow().items }),
    );
    await service.update(
      'o1',
      { items: [{ productId: 'p20', quantity: 4 }] },
      'co',
    );
    expect(stockCalls(tx)).toEqual([
      ['release', 'p20', 10],
      ['release', 'p1', 2],
      ['hold', 'p20', 4],
    ]);
  });

  it('leaves stock alone when only the slot or note changes', async () => {
    const { service, tx } = setup();
    await service.update('o1', { note: 'Ring twice' }, 'co');
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('toOrderView', () => {
  it('flags overdue and late pending orders', () => {
    const yesterday = orderRow({
      deliveryDate: new Date('2000-01-01T00:00:00.000Z'),
    });
    expect(toOrderView(yesterday as any).isOverdue).toBe(true);

    const ended = orderRow({ slotFrom: '00:00', slotTo: '00:00' });
    // '00:00' <= any time today, so the slot is over
    expect(toOrderView(ended as any).isLate).toBe(true);

    const delivered = orderRow({
      status: 'DELIVERED',
      slotFrom: '00:00',
      slotTo: '00:00',
    });
    expect(toOrderView(delivered as any).isLate).toBe(false);
  });

  it('builds the summary, total and area', () => {
    const v = toOrderView(orderRow() as any);
    expect(v.itemsSummary).toBe('10 × 20L Water Can +1 more');
    expect(v.estimatedTotal).toBe(520);
    expect(v.customer.area).toBe('Lake View');
    expect(v.assignedTo).toEqual({ id: 'u1', name: 'Ravi Kumar' });
  });

  it('says who took the order and where', () => {
    const web = toOrderView(orderRow() as any);
    expect(web.takenBy).toEqual({ id: 'staff', name: 'Meena S' });
    expect(web.source).toBe('WEB');
    const app = toOrderView(orderRow({ clientRequestId: 'r1' }) as any);
    expect(app.source).toBe('APP');
  });
});

describe('findAll scoping', () => {
  it('always limits a delivery boy to his own orders', async () => {
    const { service, prisma } = setup();
    Object.assign(prisma.deliveryOrder, {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    });

    await service.findAll(
      { assignedToId: 'u9', page: 1, limit: 20 },
      'co',
      boy('u1'),
    );

    const where = (prisma.deliveryOrder as any).findMany.mock.calls[0][0].where;
    expect(where.AND).toContainEqual({ assignedToId: 'u1' });
    expect(where.AND).not.toContainEqual({ assignedToId: 'u9' });
  });
});

describe('delivery-time', () => {
  it('formats slots like the frontend', () => {
    expect(slotText('09:00', '11:00')).toBe('9–11 AM');
    expect(slotText('10:00', '12:00')).toBe('10 AM–12 PM');
    expect(slotText(null, null)).toBeNull();
  });

  it('uses India time', () => {
    const t = new Date('2026-12-17T20:00:00.000Z'); // 01:30 next day in IST
    expect(todayIST(t)).toBe('2026-12-18');
    expect(nowTimeIST(t)).toBe('01:30');
  });
});

describe('DeliveryOrdersService.remove', () => {
  it('frees held stock and deletes an order with no bill', async () => {
    const { service, tx } = setup(orderRow({ stockReserved: true }));
    (tx.deliveryOrder as any).delete = jest.fn();
    await service.remove('o1', 'co');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2); // one per item
    expect((tx.deliveryOrder as any).delete).toHaveBeenCalledWith({
      where: { id: 'o1' },
    });
  });

  it('refuses while the order has a bill', async () => {
    const { service, tx } = setup(
      orderRow({ status: 'DELIVERED', invoice: { invoiceNumber: 'DEL-1' } }),
    );
    (tx.deliveryOrder as any).delete = jest.fn();
    await expect(service.remove('o1', 'co')).rejects.toThrow('DEL-1');
    expect((tx.deliveryOrder as any).delete).not.toHaveBeenCalled();
  });
});

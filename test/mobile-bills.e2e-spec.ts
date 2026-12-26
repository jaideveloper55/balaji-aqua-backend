import { randomUUID } from 'crypto';
import { PrismaClient, Role } from '@prisma/client';
import { BillingService } from '../src/billing/billing.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DeliveryOrdersService } from '../src/delivery-orders/delivery-orders.service';
import { endOfDayIST, todayIST } from '../src/delivery-orders/delivery-time';
import { MobileBillsService } from '../src/mobile/mobile-bills.service';
import { MobileCollectionsService } from '../src/mobile/mobile-collections.service';
import { MobileDevicesService } from '../src/mobile/mobile-devices.service';
import { JarEntriesService } from '../src/jar-tracking/jar-entries.service';
import type { CreateMobileCollectionDto } from '../src/mobile/dto/create-mobile-collection.dto';
import type { CreateMobileBillDto } from '../src/mobile/dto/create-mobile-bill.dto';
import type { PushService } from '../src/notifications/push.service';
import type { PrismaService } from '../src/prisma/prisma.service';

// Saves rows, so it only runs against a throwaway database given on purpose:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json mobile-bills
const url = process.env.TEST_DATABASE_URL;

(url ? describe : describe.skip)('Mobile bills', () => {
  let db: PrismaClient;
  let billing: BillingService;
  let orders: DeliveryOrdersService;
  let bills: MobileBillsService;
  let collections: MobileCollectionsService;
  let co: string, customerId: string, can: string, box: string;
  let boy: JwtPayload, otherBoy: JwtPayload;
  const alerts = jest.fn();

  const makeBoy = async (): Promise<JwtPayload> => {
    const user = await db.user.create({
      data: {
        email: `${randomUUID()}@test.local`,
        password: 'x',
        firstName: 'Test',
        lastName: 'Boy',
        role: Role.DELIVERY_BOY,
        userCompanies: { create: { companyId: co } },
      },
    });
    return { sub: user.id, role: user.role } as JwtPayload;
  };

  const state = async () => {
    const [customer, canRow, boxRow, invoices, payments] = await Promise.all([
      db.customer.findUniqueOrThrow({ where: { id: customerId } }),
      db.product.findUniqueOrThrow({ where: { id: can } }),
      db.product.findUniqueOrThrow({ where: { id: box } }),
      db.invoice.count({ where: { companyId: co } }),
      db.payment.count({ where: { companyId: co } }),
    ]);
    return {
      due: customer.outstandingBalance,
      jars: customer.jarsHeld,
      can: canRow.stock,
      box: boxRow.stock,
      held: boxRow.reserved,
      invoices,
      payments,
    };
  };

  // 3 cans at this customer's price of 30 (the usual price is 35), on credit
  const bill = (over: Partial<CreateMobileBillDto> = {}) =>
    ({
      clientRequestId: randomUUID(),
      customerId,
      items: [{ productId: can, qty: 3 }],
      expectedTotal: 90,
      jarsGiven: 3,
      jarsReturned: 1,
      payment: { cash: 0, upi: 0 },
      ...over,
    }) as CreateMobileBillDto;
  const boxes = (qty: number, over: Partial<CreateMobileBillDto> = {}) =>
    bill({
      items: [{ productId: box, qty }],
      expectedTotal: qty * 10,
      jarsGiven: 0,
      jarsReturned: 0,
      ...over,
    });
  const save = (dto: CreateMobileBillDto, user = boy) =>
    bills.create(dto, co, user);

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
    const unused = {} as never; // alerts and inventory are not part of these tests
    billing = new BillingService(
      db as unknown as PrismaService,
      unused,
      unused,
    );
    billing.notifyInvoiceStock = () => {};
    orders = new DeliveryOrdersService(
      db as unknown as PrismaService,
      billing,
      { sendToUser: alerts } as unknown as PushService,
    );
    bills = new MobileBillsService(
      db as unknown as PrismaService,
      billing,
      orders,
    );
    collections = new MobileCollectionsService(
      db as unknown as PrismaService,
      billing,
    );
  });
  afterAll(() => db.$disconnect());

  // A new company for every test, with 100 of each product and 2 jars at the customer
  beforeEach(async () => {
    co = (
      await db.company.create({ data: { name: 'Test', type: 'WATER_PLANT' } })
    ).id;
    boy = await makeBoy();
    otherBoy = await makeBoy();
    const { id: categoryId } = await db.category.create({
      data: { name: 'c', slug: 'c', companyId: co },
    });
    const product = async (sku: string, basePrice: number) =>
      (
        await db.product.create({
          data: {
            name: sku,
            sku,
            basePrice,
            stock: 100,
            categoryId,
            companyId: co,
          },
        })
      ).id;
    can = await product('CAN', 35);
    box = await product('BOX', 10);
    customerId = (
      await db.customer.create({
        data: {
          customerCode: 'C1',
          name: 'Deva',
          phone: '9000000000',
          companyId: co,
          jarsHeld: 2,
          pricing: {
            create: {
              productId: can,
              customerPrice: 30,
              companyId: co,
              effectiveFrom: new Date(0),
            },
          },
        },
      })
    ).id;
  });

  it('saves invoice, stock, dues and jars together', async () => {
    const receipt = await save(bill());
    expect(receipt).toMatchObject({
      subtotal: 90,
      previousDue: 0,
      balanceAfter: 90,
      jars: { given: 3, returned: 1, after: 4 },
    });
    expect(await state()).toMatchObject({
      due: 90,
      jars: 4,
      can: 97,
      invoices: 1,
      payments: 0,
    });
  });

  it('pays the new bill first, then the oldest dues', async () => {
    const old = await save(bill());
    const paid = await save(boxes(7, { payment: { cash: 100, upi: 0 } }));
    expect(paid).toMatchObject({ previousDue: 90, balanceAfter: 60 });
    const invoice = (id: string) =>
      db.invoice.findUniqueOrThrow({ where: { id } });
    expect((await invoice(paid.id)).status).toBe('PAID');
    expect((await invoice(old.id)).balanceDue).toBe(60);
    expect(await state()).toMatchObject({ due: 60, box: 93, payments: 2 });
  });

  it('bills once when the same request comes again, even at the same moment', async () => {
    const dto = boxes(1);
    const sent = await Promise.all([save(dto), save(dto), save(dto)]);
    sent.push(await save(dto));
    expect(new Set(sent.map((r) => r.id)).size).toBe(1);
    expect(await state()).toMatchObject({ box: 99, due: 10, invoices: 1 });
    await expect(save(dto, otherBoy)).rejects.toMatchObject({ status: 409 });
  });

  it('gives two different bills at the same moment their own numbers', async () => {
    const [a, b] = await Promise.all([save(boxes(1)), save(boxes(1))]);
    expect(a.invoiceNo).not.toBe(b.invoiceNo);
    expect(await state()).toMatchObject({ box: 98, due: 20 });
  });

  it('changes nothing when a bill is refused', async () => {
    const before = await state();
    const refused: [Partial<CreateMobileBillDto>, number][] = [
      [{ expectedTotal: 105 }, 409], // shown at the wrong price
      [{ payment: { cash: 500, upi: 0 } }, 400], // more than owed
      [{ jarsReturned: 50 }, 400],
      [{ items: [{ productId: can, qty: 500 }], expectedTotal: 15000 }, 400],
    ];
    for (const [over, status] of refused) {
      await expect(save(bill(over))).rejects.toMatchObject({ status });
    }
    expect(await state()).toEqual(before);
  });

  describe('walk-in', () => {
    // 3 cans at the usual price of 35
    const walkIn = (over: Partial<CreateMobileBillDto> = {}) =>
      bill({
        customerId: undefined,
        walkIn: { name: 'Ravi', phone: '9876543210' },
        expectedTotal: 105,
        payment: { cash: 105, upi: 0 },
        ...over,
      });

    it('saves a paid invoice without touching any customer account', async () => {
      const receipt = await save(walkIn({ payment: { cash: 60, upi: 45 } }));
      expect(receipt).toMatchObject({
        customerId: null,
        customerName: 'Ravi',
        customerPhone: '9876543210',
        subtotal: 105,
        received: 105,
        balanceAfter: 0,
        jars: { given: 0, returned: 0 },
      });
      const invoice = await db.invoice.findUniqueOrThrow({
        where: { id: receipt.id },
        include: { payments: true },
      });
      expect(invoice).toMatchObject({
        invoiceType: 'WALK_IN',
        walkInName: 'Ravi',
        customerId: null,
        status: 'PAID',
        balanceDue: 0,
      });
      expect(invoice.payments.map((p) => [p.paymentMode, p.amount])).toEqual(
        expect.arrayContaining([
          ['CASH', 60],
          ['UPI', 45],
        ]),
      );
      expect(await state()).toMatchObject({ due: 0, jars: 2, can: 97 });
      expect((await bills.findToday(co, boy)).map((b) => b.id)).toEqual([
        receipt.id,
      ]);
    });

    it('saves once when sent again, even at the same moment', async () => {
      const dto = walkIn();
      const sent = await Promise.all([save(dto), save(dto), save(dto)]);
      expect(new Set(sent.map((r) => r.id)).size).toBe(1);
      expect(await state()).toMatchObject({ can: 97, invoices: 1, payments: 1 });
    });

    it('changes nothing when refused', async () => {
      const before = await state();
      for (const over of [
        { payment: { cash: 100, upi: 0 } }, // not fully paid
        { payment: { cash: 0, upi: 0 } }, // credit
        { payment: { cash: 105, upi: 5 } }, // too much
        { walkIn: undefined }, // nobody
        { customerId }, // both
        { orderId: randomUUID() },
        { expectedTotal: 90, payment: { cash: 90, upi: 0 } }, // a customer's special price
        {
          items: [{ productId: can, qty: 101 }],
          expectedTotal: 3535,
          payment: { cash: 3535, upi: 0 },
        }, // not enough stock
      ]) {
        await expect(save(walkIn(over))).rejects.toThrow();
      }
      expect(await state()).toEqual(before);
    });
  });

  it('delivers an order at its booked price, once, by its own delivery boy', async () => {
    const order = await orders.create(
      {
        customerId,
        assignedToId: boy.sub,
        deliveryDate: todayIST(),
        items: [{ productId: box, quantity: 7 }],
      },
      co,
      boy.sub,
    );
    await db.product.update({ where: { id: box }, data: { basePrice: 12 } });
    // 2 boxes less than ordered, 1 extra can
    const dto = bill({
      orderId: order.id,
      items: [
        { productId: box, qty: 5 },
        { productId: can, qty: 1 },
      ],
      expectedTotal: 80,
      jarsGiven: 1,
      jarsReturned: 0,
      payment: { cash: 0, upi: 80 },
    });

    await expect(save(dto, otherBoy)).rejects.toMatchObject({ status: 403 });
    expect((await state()).held).toBe(7);

    const [first, second] = await Promise.all([save(dto), save(dto)]);
    expect(second.id).toBe(first.id);
    expect(await state()).toMatchObject({ box: 95, held: 0, can: 99, due: 0 });
    expect(await orders.findOne(order.id, co, boy)).toMatchObject({
      status: 'DELIVERED',
      bill: { id: first.id },
    });
    await expect(
      save({ ...dto, clientRequestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('shows the jars in the jar history, and removes them on cancel', async () => {
    const { id } = await save(bill());
    const find = () =>
      db.jarEntry.findMany({ where: { companyId: co, customerId } });
    expect(await find()).toMatchObject([
      { type: 'VISIT', given: 3, collected: 1, driverId: boy.sub },
    ]);
    await billing.cancelInvoice(id, co, boy.sub);
    expect(await find()).toEqual([]);
  });

  it('takes the jars back once when the office cancels, then deletes the bill', async () => {
    const receipt = await save(bill());
    await billing.cancelInvoice(receipt.id, co, boy.sub);
    expect(await state()).toMatchObject({ jars: 2, can: 100, due: 0 });
    await billing.deleteInvoice(receipt.id, co, boy.sub);
    expect(await state()).toMatchObject({ jars: 2, can: 100, due: 0 });
  });

  it("lists a delivery boy's own bills, and everyone's for the office", async () => {
    const mine = await save(bill());
    const newer = await save(boxes(1));
    const other = await save(boxes(2), otherBoy);
    const office = { sub: 'office', role: Role.SUPER_ADMIN } as JwtPayload;
    const ids = async (user: JwtPayload, company = co) =>
      (await bills.findToday(company, user)).map((b) => b.id);

    expect(await ids(boy)).toEqual([newer.id, mine.id]);
    expect(await ids(otherBoy)).toEqual([other.id]);
    expect(await ids(office)).toEqual([other.id, newer.id, mine.id]);
    expect(await ids(office, 'another-company')).toEqual([]);

    // Opened from the list, a bill is exactly what was shown when it was saved
    expect(await bills.findOne(mine.id, co, boy)).toEqual(mine);
    expect((await bills.findOne(mine.id, co, office)).id).toBe(mine.id);
    for (const [user, company] of [
      [otherBoy, co],
      [office, 'another-company'],
    ] as const) {
      await expect(bills.findOne(mine.id, company, user)).rejects.toMatchObject(
        { status: 404 },
      );
    }
  });

  it('starts the day at midnight in India', async () => {
    const made = await save(bill());
    const midnight = new Date(`${todayIST()}T00:00:00+05:30`).getTime();
    const listedAt = async (time: number) => {
      await db.mobileBill.update({
        where: { invoiceId: made.id },
        data: { createdAt: new Date(time) },
      });
      return (await bills.findToday(co, boy)).length;
    };
    expect(await listedAt(midnight)).toBe(1);
    expect(await listedAt(midnight - 1)).toBe(0);
    expect((await bills.findOne(made.id, co, boy)).id).toBe(made.id);
  });

  it('shows office changes: a cancelled bill stays, a deleted one goes', async () => {
    const made = await save(bill());
    await billing.cancelInvoice(made.id, co, boy.sub);
    expect(await bills.findToday(co, boy)).toMatchObject([
      { id: made.id, cancelled: true },
    ]);
    await billing.deleteInvoice(made.id, co, boy.sub);
    expect(await bills.findToday(co, boy)).toEqual([]);
  });

  describe('split payment', () => {
    const payments = () =>
      db.payment.findMany({
        where: { companyId: co },
        orderBy: { paymentNumber: 'asc' },
        select: { amount: true, paymentMode: true, invoiceId: true },
      });

    it('puts cash and UPI on the invoice and the rest on credit', async () => {
      const saved = await save(bill({ payment: { cash: 40, upi: 20.5 } }));
      expect(saved).toMatchObject({
        payments: [
          { method: 'CASH', amount: 40 },
          { method: 'UPI', amount: 20.5 },
        ],
        received: 60.5,
        balanceAfter: 29.5,
      });
      expect(await payments()).toEqual([
        { amount: 40, paymentMode: 'CASH', invoiceId: saved.id },
        { amount: 20.5, paymentMode: 'UPI', invoiceId: saved.id },
      ]);
      expect(
        await db.invoice.findUniqueOrThrow({ where: { id: saved.id } }),
      ).toMatchObject({
        status: 'PARTIAL',
        paidAmount: 60.5,
        balanceDue: 29.5,
      });
      expect(await state()).toMatchObject({ due: 29.5 });
    });

    it('pays this bill first, then old dues', async () => {
      const old = await save(bill()); // owes 90
      const saved = await save(bill({ payment: { cash: 70, upi: 50 } }));
      expect(await payments()).toEqual([
        { amount: 70, paymentMode: 'CASH', invoiceId: saved.id },
        { amount: 20, paymentMode: 'UPI', invoiceId: saved.id },
        { amount: 30, paymentMode: 'UPI', invoiceId: null },
      ]);
      const due = async (id: string) =>
        (await db.invoice.findUniqueOrThrow({ where: { id } })).balanceDue;
      expect([await due(saved.id), await due(old.id)]).toEqual([0, 60]);
      expect(await state()).toMatchObject({ due: 60 });
    });

    it('refuses parts that together are more than is owed', async () => {
      const before = await state();
      await expect(
        save(bill({ payment: { cash: 60, upi: 60 } })),
      ).rejects.toMatchObject({ status: 400 });
      expect(await state()).toEqual(before);
    });
  });

  describe('due date', () => {
    const inDays = (n: number) =>
      todayIST(new Date(Date.now() + n * 86_400_000));
    const savedDue = async (id: string) =>
      (await db.invoice.findUniqueOrThrow({ where: { id } })).dueDate;

    it('keeps the day for the part on credit, to the end of that day in India', async () => {
      const dueDate = inDays(30);
      const receipt = await save(
        bill({ payment: { cash: 40, upi: 20 }, dueDate }),
      );
      expect(receipt).toMatchObject({ balanceAfter: 30, dueDate });
      expect(await savedDue(receipt.id)).toEqual(endOfDayIST(dueDate));
    });

    it('is not overdue on the due day itself', async () => {
      await save(bill({ dueDate: inDays(0) }));
      const overdue = await billing.findAllInvoices(
        { status: 'OVERDUE' } as never,
        co,
      );
      expect(JSON.stringify(overdue)).not.toContain('INV-');
    });

    it('is left out of a paid bill, and is optional', async () => {
      const paid = await save(
        bill({ payment: { cash: 90, upi: 0 }, dueDate: inDays(7) }),
      );
      expect(paid.dueDate).toBeNull();
      expect(await savedDue(paid.id)).toBeNull();
      expect((await save(bill())).dueDate).toBeNull();
    });

    it('refuses a past or far day and changes nothing', async () => {
      const before = await state();
      await expect(save(bill({ dueDate: inDays(-1) }))).rejects.toThrow(
        'passed',
      );
      await expect(save(bill({ dueDate: inDays(400) }))).rejects.toThrow(
        'within a year',
      );
      expect(await state()).toEqual(before);
    });
  });

  describe('collecting without a sale', () => {
    const collect = (
      over: Partial<CreateMobileCollectionDto> = {},
      user = boy,
    ) =>
      collections.create(
        {
          clientRequestId: randomUUID(),
          customerId,
          payment: { cash: 50, upi: 0 },
          jarsReturned: 2,
          ...over,
        },
        co,
        user,
      );

    // Owes 90 for 3 cans and holds 4 jars
    beforeEach(() => save(bill()));

    it('takes old dues and jars together, without touching stock', async () => {
      const saved = await collect();
      expect(saved).toMatchObject({
        payments: [{ method: 'CASH', amount: 50 }],
        received: 50,
        previousDue: 90,
        balanceAfter: 40,
        jarsReturned: 2,
        jarsAfter: 2,
      });
      expect(await state()).toMatchObject({
        due: 40,
        jars: 2,
        can: 97,
        invoices: 1,
        payments: 1,
      });
      const [invoice] = await db.invoice.findMany({ where: { companyId: co } });
      expect(invoice).toMatchObject({ balanceDue: 40, status: 'PARTIAL' });
    });

    it('takes only money, or only jars', async () => {
      const money = await collect({ jarsReturned: 0 });
      expect(money).toMatchObject({ received: 50, jarsReturned: 0 });
      const jars = await collect({ payment: { cash: 0, upi: 0 } });
      expect(jars).toMatchObject({ payments: [], received: 0, jarsAfter: 2 });
      expect(await state()).toMatchObject({ due: 40, jars: 2, payments: 1 });
    });

    it('saves once when sent again, even at the same moment', async () => {
      const over = { clientRequestId: randomUUID() };
      const sent = await Promise.all([collect(over), collect(over)]);
      sent.push(await collect(over));
      expect(new Set(sent.map((c) => c.id)).size).toBe(1);
      expect(await state()).toMatchObject({ due: 40, jars: 2, payments: 1 });
      await expect(collect(over, otherBoy)).rejects.toMatchObject({
        status: 409,
      });
    });

    it('never takes more than is owed when two are saved at once', async () => {
      const over: Partial<CreateMobileCollectionDto> = {
        payment: { cash: 0, upi: 60 },
        jarsReturned: 0,
      };
      const results = await Promise.allSettled([collect(over), collect(over)]);
      expect(results.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      expect(await state()).toMatchObject({ due: 30, payments: 1 });
    });

    it('changes nothing when refused', async () => {
      const before = await state();
      for (const over of [
        { payment: { cash: 0, upi: 0 }, jarsReturned: 0 },
        { payment: { cash: 90.01, upi: 0 } },
        { jarsReturned: 5 },
      ] as Partial<CreateMobileCollectionDto>[]) {
        await expect((async () => collect(over))()).rejects.toMatchObject({
          status: 400,
        });
      }
      expect(await state()).toEqual(before);
    });

    it('splits old dues between cash and UPI', async () => {
      const saved = await collect({
        payment: { cash: 30, upi: 25.5 },
        jarsReturned: 0,
      });
      expect(saved).toMatchObject({
        payments: [
          { method: 'CASH', amount: 30 },
          { method: 'UPI', amount: 25.5 },
        ],
        received: 55.5,
        balanceAfter: 34.5,
      });
      expect(await state()).toMatchObject({ due: 34.5, payments: 2 });
      // Each part fits, together they don't
      await expect(
        collect({ payment: { cash: 20, upi: 20 }, jarsReturned: 0 }),
      ).rejects.toMatchObject({ status: 400 });
      expect(await state()).toMatchObject({ due: 34.5, payments: 2 });
    });

    it('is seen by the one who collected and the office only', async () => {
      const { id } = await collect();
      const office = { sub: 'office', role: Role.STAFF } as JwtPayload;
      const today = async (user: JwtPayload) =>
        (await collections.findToday(co, user)).map((c) => c.id);
      expect(await today(boy)).toEqual([id]);
      expect(await today(office)).toEqual([id]);
      expect(await today(otherBoy)).toEqual([]);
      await expect(collections.findOne(id, co, otherBoy)).rejects.toMatchObject(
        { status: 404 },
      );
    });

    it('follows corrections made by the office', async () => {
      const { id } = await collect();
      const row = await db.mobileCollection.findUniqueOrThrow({
        where: { id },
        include: { payments: true },
      });
      const paymentId = row.payments[0].id;

      await billing.updatePayment(paymentId, { amount: 30 }, co);
      expect(await collections.findOne(id, co, boy)).toMatchObject({
        received: 30,
        balanceAfter: 60,
      });

      await billing.deletePayment(paymentId, co, boy.sub);
      expect(await collections.findToday(co, boy)).toMatchObject([
        { received: 0, payments: [], jarsReturned: 2 },
      ]);
      expect(await state()).toMatchObject({ due: 90, jars: 2 });

      const jarEntries = new JarEntriesService(db as unknown as PrismaService);
      await db.jarEntry.create({
        data: { type: 'ADDED', quantity: 100, date: new Date(), companyId: co },
      });
      await jarEntries.remove(row.jarEntryId!, co);
      expect(await collections.findToday(co, boy)).toEqual([]);
      expect(await state()).toMatchObject({ due: 90, jars: 4 });
    });
  });

  it('keeps an order pending when it could not be delivered', async () => {
    const order = await orders.create(
      {
        customerId,
        assignedToId: boy.sub,
        deliveryDate: todayIST(),
        items: [{ productId: box, quantity: 7 }],
      },
      co,
      boy.sub,
    );
    const failed = { reason: 'Shop closed' };
    await expect(
      orders.markFailed(order.id, failed, co, otherBoy),
    ).rejects.toMatchObject({ status: 403 });
    expect(await orders.markFailed(order.id, failed, co, boy)).toMatchObject({
      status: 'PENDING',
      failedAttempt: failed,
    });
    expect((await state()).held).toBe(7);

    // A changed note is not a new plan; another delivery boy is
    expect(
      await orders.update(order.id, { note: 'Ring twice' }, co),
    ).toMatchObject({ failedAttempt: failed });
    expect(await orders.assign(order.id, otherBoy.sub, co)).toMatchObject({
      failedAttempt: null,
    });
    await orders.assign(order.id, boy.sub, co);
    await orders.markFailed(order.id, failed, co, boy);

    // Going back later works like any other delivery
    const saved = await save(boxes(7, { orderId: order.id }));
    expect(await orders.findOne(order.id, co, boy)).toMatchObject({
      status: 'DELIVERED',
      failedAttempt: null,
      bill: { id: saved.id },
    });
    await expect(
      orders.markFailed(order.id, failed, co, boy),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('alerts a delivery boy once, when an order becomes theirs', async () => {
    alerts.mockClear();
    const alerted = () => alerts.mock.calls.map(([id]) => id as string);
    const dto = {
      customerId,
      deliveryDate: todayIST(),
      items: [{ productId: box, quantity: 7 }],
    };
    const { customer } = await orders.create(
      { ...dto, assignedToId: boy.sub },
      co,
      boy.sub,
    );
    expect(alerts).toHaveBeenCalledWith(boy.sub, {
      title: `New order: ${customer.name}`,
      body: expect.stringMatching(/^Today · 7 × /) as string,
    });

    alerts.mockClear();
    const { id } = await orders.create(dto, co, boy.sub);
    expect(alerted()).toEqual([]); // nobody assigned yet
    await orders.assign(id, boy.sub, co);
    await orders.assign(id, boy.sub, co);
    await orders.update(id, { note: 'Ring twice' }, co);
    await orders.update(id, { assignedToId: otherBoy.sub }, co);
    await orders.assign(id, null, co);
    expect(alerted()).toEqual([boy.sub, otherBoy.sub]);

    // Refused: nothing saved, so no alert
    await expect(
      orders.create(
        {
          ...dto,
          assignedToId: boy.sub,
          items: [{ productId: box, quantity: 9999 }],
        },
        co,
        boy.sub,
      ),
    ).rejects.toBeDefined();
    expect(alerted()).toHaveLength(2);
  });

  it('keeps one owner per phone', async () => {
    const devices = new MobileDevicesService(db as unknown as PrismaService);
    const token = randomUUID();
    const owner = async () =>
      (await db.mobileDevice.findUnique({ where: { token } }))?.userId;
    await devices.register(token, boy.sub);
    await devices.register(token, otherBoy.sub);
    expect(await owner()).toBe(otherBoy.sub);
    await devices.remove(token, boy.sub); // no longer their phone
    expect(await owner()).toBe(otherBoy.sub);
    await devices.remove(token, otherBoy.sub);
    expect(await owner()).toBeUndefined();
  });
});

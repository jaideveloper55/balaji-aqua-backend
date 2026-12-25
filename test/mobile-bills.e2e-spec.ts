import { randomUUID } from 'crypto';
import { PrismaClient, Role } from '@prisma/client';
import { BillingService } from '../src/billing/billing.service';
import type { JwtPayload } from '../src/common/decorators/current-user.decorator';
import { DeliveryOrdersService } from '../src/delivery-orders/delivery-orders.service';
import { todayIST } from '../src/delivery-orders/delivery-time';
import { MobileBillsService } from '../src/mobile/mobile-bills.service';
import type { CreateMobileBillDto } from '../src/mobile/dto/create-mobile-bill.dto';
import type { PrismaService } from '../src/prisma/prisma.service';

// Saves rows, so it only runs against a throwaway database given on purpose:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json mobile-bills
const url = process.env.TEST_DATABASE_URL;

(url ? describe : describe.skip)('Mobile bills', () => {
  let db: PrismaClient;
  let billing: BillingService;
  let orders: DeliveryOrdersService;
  let bills: MobileBillsService;
  let co: string, customerId: string, can: string, box: string;
  let boy: JwtPayload, otherBoy: JwtPayload;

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
      payment: { method: 'CREDIT', amount: 0 },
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
    orders = new DeliveryOrdersService(db as unknown as PrismaService, billing);
    bills = new MobileBillsService(
      db as unknown as PrismaService,
      billing,
      orders,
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
    const paid = await save(
      boxes(7, { payment: { method: 'CASH', amount: 100 } }),
    );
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
      [{ payment: { method: 'CASH', amount: 500 } }, 400], // more than owed
      [{ jarsReturned: 50 }, 400],
      [{ items: [{ productId: can, qty: 500 }], expectedTotal: 15000 }, 400],
    ];
    for (const [over, status] of refused) {
      await expect(save(bill(over))).rejects.toMatchObject({ status });
    }
    expect(await state()).toEqual(before);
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
      payment: { method: 'UPI', amount: 80 },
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

  it('takes the jars back once when the office cancels, then deletes the bill', async () => {
    const receipt = await save(bill());
    await billing.cancelInvoice(receipt.id, co, boy.sub);
    expect(await state()).toMatchObject({ jars: 2, can: 100, due: 0 });
    await billing.deleteInvoice(receipt.id, co, boy.sub);
    expect(await state()).toMatchObject({ jars: 2, can: 100, due: 0 });
  });
});

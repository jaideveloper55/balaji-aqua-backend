import { PaymentMode, PrismaClient } from '@prisma/client';
import { BillingService } from '../src/billing/billing.service';
import { CartService } from '../src/billing/cart.service';
import { CustomersService } from '../src/customers/customers.service';
import {
  CustomerType,
  DeliveryFrequency,
  PaymentMode as CustomerPaymentMode,
} from '../src/customers/dto/create-customer.dto';
import { DashboardService } from '../src/dashboard/dashboard.service';
import { EventOrdersService } from '../src/event-orders/event-orders.service';
import { ExpensesService } from '../src/expenses/expenses.service';
import { InventoryService } from '../src/inventory/Inventory.service';
import { NotificationService } from '../src/notifications/notification.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { ProductsService } from '../src/products/products.service';
import { RecurringService } from '../src/recurring-expenses/recurring.service';

// These tests save real rows (some need two requests at the same moment), so
// they only run against an empty database that is given on purpose:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json money
const url = process.env.TEST_DATABASE_URL;

(url ? describe : describe.skip)('Money and stock stay correct', () => {
  let db: PrismaClient;
  let billing: BillingService;
  let cart: CartService;
  let customers: CustomersService;
  let dashboard: DashboardService;
  let events: EventOrdersService;
  let inventory: InventoryService;
  let products: ProductsService;
  let n = Date.now() % 1_000_000;

  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url });
    const prisma = db as unknown as PrismaService;
    const quiet = new Proxy(
      {},
      { get: () => () => Promise.resolve() },
    ) as NotificationService;
    inventory = new InventoryService(prisma, quiet);
    billing = new BillingService(prisma, quiet, inventory);
    cart = new CartService(prisma, billing);
    customers = new CustomersService(prisma);
    dashboard = new DashboardService(prisma);
    events = new EventOrdersService(prisma, billing);
    products = new ProductsService(prisma, quiet);
  });
  afterAll(() => db.$disconnect());

  async function setup(openingBalance = 0) {
    n++;
    const company = await db.company.create({
      data: { name: `Test ${n}`, type: 'WATER_PLANT' },
    });
    const c = company.id;
    const user = await db.user.create({
      data: {
        email: `${c}@example.test`,
        password: 'unused',
        firstName: 'Test',
        lastName: 'User',
      },
    });
    const category = await db.category.create({
      data: { name: 'Finished Goods', slug: 'fg', companyId: c },
    });
    const product = (name: string, stock: number) =>
      db.product.create({
        data: {
          name,
          sku: name.toUpperCase(),
          basePrice: 100,
          stock,
          categoryId: category.id,
          companyId: c,
        },
      });
    const box = await product('box', 100);
    const customer = await customers.create(
      {
        name: 'Customer',
        phone: String(9_000_000_000 + n),
        type: CustomerType.RESIDENTIAL,
        deliveryFrequency: DeliveryFrequency.DAILY,
        paymentMode: CustomerPaymentMode.CASH,
        outstandingBalance: openingBalance,
        addressLine1: 'Main Road',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600001',
      },
      c,
    );
    const due = async () =>
      (await db.customer.findUniqueOrThrow({ where: { id: customer.id } }))
        .outstandingBalance;
    const stock = async (id = box.id) =>
      (await db.product.findUniqueOrThrow({ where: { id } })).stock;
    const sell = (quantity: number) =>
      billing.createInvoice(
        {
          invoiceType: 'SALE',
          customerId: customer.id,
          items: [{ productId: box.id, quantity, unitPrice: 100 }],
        },
        c,
        user.id,
      );
    const pay = (amount: number, invoiceId?: string, paymentDate?: string) =>
      billing.createPayment(
        {
          customerId: customer.id,
          invoiceId,
          amount,
          paymentMode: PaymentMode.CASH,
          paymentDate,
        },
        c,
        user.id,
      );
    const event = () =>
      events.create(
        {
          eventName: 'Event',
          eventType: 'WEDDING',
          expectedGuests: 10,
          eventDate: '2030-01-01',
          deliveryTime: '10:00',
          customerId: customer.id,
          customerName: 'Customer',
          customerPhone: '9000000000',
          venueName: 'Hall',
          venueAddress: 'Road',
          venueCity: 'City',
          items: [{ productId: box.id, quantity: 10, unitPrice: 100 }],
        },
        c,
        user.id,
      );
    /** The last running balance in the ledger must equal the saved due. */
    const ledgerMatches = async () => {
      const last = await db.customerLedger.findFirst({
        where: { customerId: customer.id },
        orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      });
      expect(last?.balance ?? 0).toBeCloseTo(await due(), 2);
    };
    const u = user.id;
    return { c, u, box, customer, product, due, stock, sell, pay, event, ledgerMatches };
  }

  const outcome = (results: PromiseSettledResult<unknown>[]) =>
    results.map((r) => r.status).sort();

  describe('1. editing a customer', () => {
    it('keeps the due when an out-of-date form is saved', async () => {
      const t = await setup();
      await t.sell(10);
      await expect(
        customers.update(t.customer.id, { notes: 'x', outstandingBalance: 0 }, t.c),
      ).rejects.toThrow('current due is ₹1000');
      expect(await t.due()).toBe(1000);
      await customers.update(t.customer.id, { notes: 'x', outstandingBalance: 1000 }, t.c);
      await customers.update(t.customer.id, { notes: 'y' }, t.c);
      expect(await t.due()).toBe(1000);
    });

    it('still lets the opening balance be corrected before any bill', async () => {
      const t = await setup(500);
      await customers.update(t.customer.id, { outstandingBalance: 700 }, t.c);
      expect(await t.due()).toBe(700);
    });
  });

  describe('2. events paid from Billing', () => {
    it.each(['event bill', 'account'])('shows a payment on the %s in Events', async (via) => {
      const t = await setup();
      const e = await t.event();
      const bill = await db.invoice.findUniqueOrThrow({ where: { eventOrderId: e.id } });
      await t.pay(1000, via === 'event bill' ? bill.id : undefined);
      expect(await events.findOne(e.id, t.c)).toMatchObject({
        advancePaid: 1000,
        balanceDue: 0,
        paymentStatus: 'PAID',
      });
      await expect(
        events.recordPayment(e.id, { amount: 1000, paymentMode: 'CASH' }, t.c, t.u),
      ).rejects.toThrow();
      expect(await t.due()).toBe(0);
      await t.ledgerMatches();
    });

    it('keeps both in step when that payment is corrected or removed', async () => {
      const t = await setup();
      const e = await t.event();
      const bill = await db.invoice.findUniqueOrThrow({ where: { eventOrderId: e.id } });
      await t.pay(1000, bill.id);
      const direct = await db.payment.findFirstOrThrow({ where: { companyId: t.c } });
      await billing.updatePayment(direct.id, { amount: 400 }, t.c);
      expect(await events.findOne(e.id, t.c)).toMatchObject({ advancePaid: 400, balanceDue: 600 });
      await t.pay(600);
      expect(await events.findOne(e.id, t.c)).toMatchObject({ advancePaid: 1000, balanceDue: 0 });
      const account = await db.payment.findFirstOrThrow({ where: { companyId: t.c, invoiceId: null } });
      await billing.deletePayment(account.id, t.c, t.u);
      expect(await events.findOne(e.id, t.c)).toMatchObject({
        advancePaid: 400,
        balanceDue: 600,
        paymentStatus: 'PARTIAL',
      });
      expect(await t.due()).toBe(600);
      await t.ledgerMatches();
    });

    it('stops a second collection on an event that was paid before this fix', async () => {
      const t = await setup();
      const e = await t.event();
      await db.invoice.update({
        where: { eventOrderId: e.id },
        data: { paidAmount: 1000, balanceDue: 0, status: 'PAID' },
      });
      await expect(
        events.recordPayment(e.id, { amount: 1000, paymentMode: 'CASH' }, t.c, t.u),
      ).rejects.toThrow('may already be paid');
    });

    it('covers an event bill cleared by an extra payment at checkout', async () => {
      const t = await setup();
      const e = await t.event();
      await cart.updateSettings({ customerId: t.customer.id }, t.u, t.c);
      await cart.addItem({ productId: t.box.id, quantity: 1 }, t.u, t.c);
      await cart.checkout({ paymentMode: 'CASH', amountPaid: 100, extraPayment: 1000 }, t.u, t.c);
      expect(await events.findOne(e.id, t.c)).toMatchObject({ advancePaid: 1000, balanceDue: 0 });
      expect(await t.due()).toBe(0);
    });
  });

  describe('3. deleting a bill cleared by an extra payment', () => {
    it.each([
      ['first', 'new'],
      ['second', 'new'],
      ['first', 'old'],
      ['second', 'old'],
    ])('leaves no due after deleting the %s bill (%s records)', async (which, format) => {
      const t = await setup();
      const bills = [await t.sell(1), await t.sell(2)];
      await cart.updateSettings({ customerId: t.customer.id }, t.u, t.c);
      await cart.addItem({ productId: t.box.id, quantity: 1 }, t.u, t.c);
      await cart.checkout({ paymentMode: 'CASH', amountPaid: 100, extraPayment: 300 }, t.u, t.c);
      expect(await t.due()).toBe(0);
      await t.ledgerMatches();

      if (format === 'old') {
        // Put the ledger back to one combined row, as older versions saved it.
        const [first, ...rest] = await db.customerLedger.findMany({
          where: { companyId: t.c, description: { startsWith: 'Extra payment against' } },
          orderBy: { referenceNo: 'asc' },
        });
        await db.customerLedger.deleteMany({ where: { id: { in: rest.map((r) => r.id) } } });
        await db.customerLedger.update({
          where: { id: first.id },
          data: {
            creditAmount: 300,
            description: 'Extra payment of ₹300 against previous outstanding',
          },
        });
      }

      await billing.deleteInvoice(bills[which === 'first' ? 0 : 1].id, t.c, t.u);
      expect(await t.due()).toBe(0);
      await t.ledgerMatches();
    });
  });

  describe('3b. deleting a bill cleared by an on-account payment', () => {
    const open = async (customerId: string) => {
      const bills = await db.invoice.findMany({
        where: { customerId },
        orderBy: [{ invoiceDate: 'asc' }, { invoiceNumber: 'asc' }],
      });
      return bills.map((b) => [b.paidAmount, b.balanceDue, b.status]);
    };

    it('moves that payment to the oldest open bill', async () => {
      const t = await setup();
      const first = await t.sell(1);
      await t.sell(2);
      await t.sell(5);
      await t.pay(100);
      await billing.deleteInvoice(first.id, t.c, t.u);
      expect(await t.due()).toBe(600);
      expect(await open(t.customer.id)).toEqual([
        [100, 100, 'PARTIAL'],
        [0, 500, 'CONFIRMED'],
      ]);
      await t.ledgerMatches();
    });

    it("does not move the deleted bill's own receipts", async () => {
      const t = await setup();
      const first = await t.sell(1);
      await t.sell(2);
      await t.pay(100, first.id);
      await billing.deleteInvoice(first.id, t.c, t.u);
      expect(await t.due()).toBe(200);
      expect(await open(t.customer.id)).toEqual([[0, 200, 'CONFIRMED']]);
      await t.ledgerMatches();
    });

    it('keeps money left after every bill is paid as credit', async () => {
      const t = await setup();
      const first = await t.sell(5);
      await t.sell(2);
      await t.pay(500);
      await billing.deleteInvoice(first.id, t.c, t.u);
      expect(await t.due()).toBe(-300);
      expect(await open(t.customer.id)).toEqual([[200, 0, 'PAID']]);
      await t.ledgerMatches();
    });
  });

  it('4. bills exactly the cart total with a discount and GST', async () => {
    const t = await setup();
    const other = await t.product('can', 100);
    await cart.updateSettings({ customerId: t.customer.id, gstEnabled: true, discount: 100 }, t.u, t.c);
    await cart.addItem({ productId: t.box.id, quantity: 7 }, t.u, t.c);
    const view = await cart.addItem({ productId: other.id, quantity: 3, unitPrice: 33.33 }, t.u, t.c);
    const { invoice } = await cart.checkout(
      { paymentMode: 'CASH', amountPaid: view.totalAmount },
      t.u,
      t.c,
    );
    const saved = await db.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: { items: true },
    });
    expect(saved).toMatchObject({
      totalAmount: view.totalAmount,
      cgst: view.cgst,
      sgst: view.sgst,
      balanceDue: 0,
      status: 'PAID',
    });
    expect(saved.items.reduce((sum, i) => sum + i.discount, 0)).toBeCloseTo(100, 2);
    expect(await t.due()).toBe(0);
    await t.ledgerMatches();
  });

  it('5. restores stock and dues once when cancel is sent twice', async () => {
    const t = await setup();
    const bill = await t.sell(10);
    const cancel = () => billing.cancelInvoice(bill.id, t.c, t.u);
    expect(outcome(await Promise.allSettled([cancel(), cancel()]))).toEqual(['fulfilled', 'rejected']);
    expect(await t.stock()).toBe(100);
    expect(await t.due()).toBe(0);
  });

  describe('6. two payments at the same moment', () => {
    it.each([true, false])('accepts only one full payment (against a bill: %s)', async (onBill) => {
      const t = await setup();
      const bill = await t.sell(10);
      const id = onBill ? bill.id : undefined;
      const results = await Promise.allSettled([
        t.pay(1000, id, '2026-12-20'),
        t.pay(1000, id, '2026-12-21'),
      ]);
      expect(outcome(results)).toEqual(['fulfilled', 'rejected']);
      expect(await t.due()).toBe(0);
    });

    it('accepts both when both are owed', async () => {
      const t = await setup();
      const bill = await t.sell(10);
      const results = await Promise.allSettled([t.pay(400, bill.id), t.pay(600, bill.id)]);
      expect(outcome(results)).toEqual(['fulfilled', 'fulfilled']);
      expect(await db.invoice.findUnique({ where: { id: bill.id } })).toMatchObject({
        paidAmount: 1000,
        status: 'PAID',
      });
      expect(await t.due()).toBe(0);
    });
  });

  it('handles a payment and an extra payment at checkout together', async () => {
    for (let round = 0; round < 5; round++) {
      const t = await setup();
      await t.sell(3);
      await cart.updateSettings({ customerId: t.customer.id }, t.u, t.c);
      await cart.addItem({ productId: t.box.id, quantity: 1 }, t.u, t.c);
      const results = await Promise.allSettled([
        cart.checkout({ paymentMode: 'CASH', amountPaid: 100, extraPayment: 300 }, t.u, t.c),
        t.pay(300, undefined, '2026-12-20'),
      ]);
      // Whichever is second is refused with a clear message, never a deadlock.
      const failed = results.filter((r) => r.status === 'rejected');
      expect(failed).toHaveLength(1);
      expect(String((failed[0] as PromiseRejectedResult).reason)).toContain('exceeds');
      expect(await t.stock()).toBe(results[0].status === 'fulfilled' ? 96 : 97);
      expect(await t.due()).toBe(0);
      await t.ledgerMatches();
    }
  });

  it('7. moves a recurring expense by one month only', async () => {
    const t = await setup();
    const recurring = new RecurringService(db as unknown as PrismaService);
    const expenses = new ExpensesService(db as unknown as PrismaService);
    const { id } = await recurring.create(t.c, {
      name: 'Wifi',
      vendorName: 'Vendor',
      categoryName: 'Bills',
      frequency: 'MONTHLY',
      amount: 700,
      nextDue: '2026-01-10',
    });
    await recurring.processDueSchedules();
    const expense = await db.expense.findFirstOrThrow({ where: { companyId: t.c } });
    await expenses.update(t.c, expense.id, { status: 'PAID' });
    const schedule = await db.recurringExpense.findUniqueOrThrow({ where: { id } });
    expect(schedule.nextDue).toEqual(new Date('2026-02-10T00:00:00.000Z'));
    expect(schedule.lastPaidAt).not.toBeNull();
  });

  it('8. includes the opening balance on the dashboard and ledger', async () => {
    const t = await setup(5000);
    await t.sell(1);
    expect((await dashboard.getSummary(t.c)).kpis.totalOutstanding).toBe(5100);
    expect((await customers.getLedger(t.customer.id, t.c, {})).summary).toMatchObject({
      openingBalance: 5000,
      outstanding: 5100,
    });
    // On a day before the customer was added, nothing was owed yet.
    const past = await dashboard.getSummary(t.c, '2020-01-01', '2020-01-01');
    expect(past.kpis.totalOutstanding).toBe(0);
  });

  it('production reduces raw materials; billing, cancel and delete do not', async () => {
    const t = await setup();
    const sleeve = await t.product('sleeve', 1000);
    await products.setBom(t.c, t.box.id, {
      lines: [{ componentId: sleeve.id, quantityPerUnit: 30 }],
    });
    await inventory.stockIn({ productId: t.box.id, quantity: 10, source: 'PRODUCTION' }, t.c, t.u);
    expect([await t.stock(), await t.stock(sleeve.id)]).toEqual([110, 700]);
    const bill = await t.sell(4);
    await billing.cancelInvoice(bill.id, t.c, t.u);
    await billing.deleteInvoice(bill.id, t.c, t.u);
    expect([await t.stock(), await t.stock(sleeve.id)]).toEqual([110, 700]);
  });

  describe('reprinting a saved bill', () => {
    const checkout = async (
      t: Awaited<ReturnType<typeof setup>>,
      amountPaid: number,
      extraPayment?: number,
    ) => {
      await cart.addItem({ productId: t.box.id, quantity: 1 }, t.u, t.c);
      await cart.updateSettings({ customerId: t.customer.id }, t.u, t.c);
      return cart.checkout(
        { paymentMode: PaymentMode.CASH, amountPaid, extraPayment },
        t.u,
        t.c,
      );
    };

    it('shows the same dues as the first receipt, even after later bills', async () => {
      const t = await setup(500);
      const first = await checkout(t, 40);
      const second = await checkout(t, 100, 250);
      expect(first.customerBalance).toMatchObject({
        previousOutstanding: 500,
        remainingOutstanding: 560,
      });
      expect(second.customerBalance).toMatchObject({
        previousOutstanding: 560,
        paidTowardPrevious: 250,
        totalReceived: 350,
        remainingOutstanding: 310,
      });
      await t.sell(3);
      await t.pay(75);

      const reopened = await billing.findInvoiceById(second.invoice.id, t.c);
      expect(reopened.customerBalance).toEqual(second.customerBalance);
      const older = await billing.findInvoiceById(first.invoice.id, t.c);
      expect(older.customerBalance?.previousOutstanding).toBe(500);
    });

    it('covers event bills and leaves cancelled bills without dues', async () => {
      const t = await setup(500);
      const event = await t.event();
      const bill = await db.invoice.findUniqueOrThrow({
        where: { eventOrderId: event.id },
      });
      expect(
        (await billing.findInvoiceById(bill.id, t.c)).customerBalance,
      ).toMatchObject({ previousOutstanding: 500, remainingOutstanding: 1500 });

      const sale = await t.sell(1);
      await billing.cancelInvoice(sale.id, t.c, t.u);
      expect(
        (await billing.findInvoiceById(sale.id, t.c)).customerBalance,
      ).toBeNull();
    });
  });
});

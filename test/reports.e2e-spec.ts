/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import {
  DeliveryOrderStatus,
  ExpenseStatus,
  PettyCashDirection,
  Prisma,
  PrismaClient,
  Role,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { CompanyScopeGuard } from '../src/common/guards/company-scope.guard';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RolesGuard } from '../src/common/guards/roles.guard';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { ReportsModule } from '../src/reports/reports.module';

// Real HTTP calls. They save rows, so they only run on a throwaway database:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json reports
const url = process.env.TEST_DATABASE_URL;
const SECRET = 'e2e-secret';

// Three days, so the period before is 7 to 9 December
const PERIOD = { dateFrom: '2026-12-10', dateTo: '2026-12-12' };

/** India time -> the moment it is. */
const ist = (time: string) => new Date(`${time}+05:30`);

(url ? describe : describe.skip)('Reports API', () => {
  let app: INestApplication<App>;
  let db: PrismaClient;
  let ownerId: string;
  let owner: string;
  let admin: string;
  let companyId: string;
  let otherCompanyId: string;
  let count = 0;
  const next = (prefix: string) => `${prefix}-${++count}`;

  const get = (query: object, token?: string, company?: string) => {
    const r = request(app.getHttpServer()).get('/reports/business');
    if (token) r.set('Authorization', `Bearer ${token}`);
    if (company) r.set('X-Company-Id', company);
    return r.query(query);
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ JWT_ACCESS_SECRET: SECRET })],
        }),
        PassportModule,
        PrismaModule,
        ReportsModule,
      ],
      // Same global guards as app.module.ts
      providers: [
        JwtStrategy,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        { provide: APP_GUARD, useClass: CompanyScopeGuard },
      ],
    })
      .overrideProvider(PrismaService)
      .useValue(db)
      .compile();
    app = module.createNestApplication();
    // Same options as main.ts
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    await seed();
  });
  afterAll(async () => {
    await app.close();
    await db.$disconnect();
  });

  // ─── DATA ───────────────────────────────────────────────────────────────

  async function login(role: Role) {
    const user = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        password: 'unused',
        firstName: 'Test',
        lastName: role,
        role,
        userCompanies: { create: { companyId } },
      },
    });
    const token = new JwtService({ secret: SECRET }).sign({ sub: user.id });
    return { id: user.id, token };
  }

  /** A company, and shortcuts to save its records. */
  async function plant() {
    const { id } = await db.company.create({
      data: { name: 'Reports', type: 'WATER_PLANT' },
    });
    const own = { companyId: id };
    const product = async (name: string, category: string) => {
      const { id: categoryId } = await db.category.create({
        data: { name: category, slug: category, ...own },
      });
      return db.product.create({
        data: { name, sku: name, basePrice: 1, categoryId, ...own },
      });
    };
    type Item = [
      product: { id: string; name: string },
      quantity: number,
      amount: number,
      tax?: number,
    ];
    return {
      id,
      can: await product('Can', 'Cans'),
      bottle: await product('Bottle', 'Bottles'),
      customer: (
        name: string,
        outstandingBalance: number,
        gstNumber?: string,
      ) =>
        db.customer.create({
          data: {
            name,
            phone: next('phone'),
            customerCode: next('CUS'),
            outstandingBalance,
            gstNumber,
            ...own,
          },
        }),
      /** `net` is before GST; an item's amount too. */
      bill: (
        at: string,
        net: number,
        items: Item[],
        more: Partial<Prisma.InvoiceUncheckedCreateInput> = {},
      ) => {
        const { cgst = 0, sgst = 0, igst = 0 } = more;
        return db.invoice.create({
          data: {
            invoiceNumber: next('INV'),
            invoiceDate: ist(at),
            subtotal: net,
            totalAmount: net + cgst + sgst + igst,
            createdById: ownerId,
            ...own,
            ...more,
            items: {
              create: items.map(([p, quantity, amount, taxAmount = 0]) => ({
                productId: p.id,
                productName: p.name,
                sku: p.name,
                unit: 'PCS',
                quantity,
                unitPrice: amount / quantity,
                taxAmount,
                lineTotal: amount + taxAmount,
                ...own,
              })),
            },
          },
        });
      },
      expense: (
        day: string,
        categoryName: string,
        amount: number,
        status: ExpenseStatus = 'PAID',
      ) =>
        db.expense.create({
          data: {
            expenseNo: next('EXP'),
            vendorName: 'Vendor',
            description: categoryName,
            categoryName,
            amount,
            paymentMode: 'CASH',
            status,
            date: new Date(day),
            ...own,
          },
        }),
      pettyCash: (at: string, direction: PettyCashDirection, amount: number) =>
        db.pettyCashTransaction.create({
          data: {
            txnNo: next('PC'),
            direction,
            amount,
            description: 'Tea',
            balanceAfter: 0,
            txnDate: ist(at),
            ...own,
          },
        }),
      worker: () =>
        db.employee.create({
          data: {
            seq: ++count,
            name: 'Suresh',
            phone: next('phone'),
            job: 'helper',
            joinedOn: new Date('2024-01-01'),
            payType: 'MONTHLY',
            payRate: 1000,
            ...own,
          },
        }),
      /** `advance` is the part kept back to return an advance. */
      salary: async (
        employeeId: string,
        month: string,
        paidOn: string,
        amount: number,
        advance = 0,
      ) => {
        const payment = await db.salaryPayment.create({
          data: {
            employeeId,
            month,
            amount,
            mode: 'CASH',
            paidOn: new Date(paidOn),
            slip: {},
            ...own,
          },
        });
        if (!advance) return;
        await db.salaryAdvance.create({
          data: {
            employeeId,
            type: 'SALARY',
            amount: advance,
            monthly: advance,
            startMonth: month,
            givenOn: new Date('2026-12-10'), // giving it is not a cost yet
            cuts: { create: { paymentId: payment.id, amount: advance } },
            ...own,
          },
        });
      },
      delivery: (
        day: string,
        status: DeliveryOrderStatus,
        customerId: string,
        more: Partial<Prisma.DeliveryOrderUncheckedCreateInput> = {},
      ) =>
        db.deliveryOrder.create({
          data: {
            seq: ++count,
            orderNo: next('ORD'),
            status,
            customerId,
            deliveryDate: new Date(day),
            createdById: ownerId,
            ...own,
            ...more,
          },
        }),
      event: () =>
        db.eventOrder.create({
          data: {
            eventNumber: next('EVT'),
            eventName: 'Wedding',
            eventType: 'WEDDING',
            expectedGuests: 100,
            eventDate: ist('2026-12-11T00:00:00'),
            deliveryTime: '09:00',
            customerName: 'Ravi',
            customerPhone: '9876543210',
            venueName: 'Hall',
            venueAddress: 'Main road',
            venueCity: 'Coimbatore',
            createdById: ownerId,
            ...own,
          },
        }),
    };
  }

  async function seed() {
    const p = await plant();
    const other = await plant();
    companyId = p.id;
    otherCompanyId = other.id;
    ({ id: ownerId, token: owner } = await login(Role.SUPER_ADMIN));
    ({ token: admin } = await login(Role.ADMIN));

    const shop = await p.customer('Shop', 300, '33ABCDE1234F1Z5');
    const home = await p.customer('Home', -50, ' '); // paid ahead, no GST number

    // ── Bills: the first and last moment of the period count
    await p.bill('2026-12-10T00:00:00.000', 1000, [[p.can, 10, 1000, 180]], {
      customerId: shop.id,
      gstRate: 18,
      cgst: 90,
      sgst: 90,
    });
    await p.bill('2026-12-12T23:59:59.999', 200, [[p.bottle, 4, 200]]);
    // 100 discount on the event, so the items are worth 900
    await p.bill(
      '2026-12-11T10:00:00',
      900,
      [
        [p.can, 6, 600],
        [p.bottle, 4, 400],
      ],
      { customerId: home.id, eventOrderId: (await p.event()).id },
    );
    const delivered = await p.bill(
      '2026-12-11T12:00:00',
      500,
      [[p.can, 5, 500, 25]],
      { customerId: shop.id, gstRate: 5, igst: 25 },
    );
    await p.bill('2026-12-11T13:00:00', 50, []); // old bill without items
    await p.bill('2026-12-09T23:59:59.999', 400, [[p.can, 4, 400]], {
      customerId: home.id,
    });
    // Not counted: cancelled, a moment too late, before both periods
    await p.bill('2026-12-11T10:00:00', 9999, [[p.bottle, 1, 9999]], {
      status: 'CANCELLED',
    });
    await p.bill('2026-12-13T00:00:00.000', 3333, [[p.bottle, 1, 3333]]);
    await p.bill('2026-12-06T23:59:59.999', 8888, [[p.can, 1, 8888]]);

    // ── Expenses
    await p.expense('2026-12-10', 'Fuel', 300, 'APPROVED');
    await p.expense('2026-12-12', 'Rent', 200);
    await p.expense('2026-12-08', 'Fuel', 100);
    await p.expense('2026-12-11', 'Fuel', 1000, 'PENDING');
    await p.expense('2026-12-11', 'Fuel', 1000, 'REJECTED');
    await p.expense('2026-12-13', 'Fuel', 4000);

    await p.pettyCash('2026-12-10T00:00:00.000', 'OUT', 40);
    await p.pettyCash('2026-12-12T23:59:59.999', 'OUT', 60);
    await p.pettyCash('2026-12-09T12:00:00', 'OUT', 25);
    await p.pettyCash('2026-12-11T12:00:00', 'IN', 5000);
    await p.pettyCash('2026-12-13T00:00:00.000', 'OUT', 777);

    // The day it was paid counts, not the month it is for
    const { id: workerId } = await p.worker();
    await p.salary(workerId, '2026-11', '2026-12-11', 600, 150);
    await p.salary(workerId, '2026-10', '2026-12-07', 80);
    await p.salary(workerId, '2026-12', '2026-12-13', 9999);

    // ── Deliveries
    await p.delivery('2026-12-11', 'DELIVERED', shop.id, {
      invoiceId: delivered.id,
    });
    await p.delivery('2026-12-10', 'PENDING', shop.id);
    await p.delivery('2026-12-12', 'PENDING', shop.id, {
      failedReason: 'Shop closed',
    });
    await p.delivery('2026-12-12', 'CANCELLED', shop.id);
    await p.delivery('2026-12-08', 'DELIVERED', shop.id);
    await p.delivery('2026-12-13', 'DELIVERED', shop.id);

    // ── The other company, on the same day
    await other.bill('2026-12-11T10:00:00', 7777, [[other.can, 1, 7777]]);
    await other.expense('2026-12-11', 'Fuel', 5000);
    await other.pettyCash('2026-12-11T10:00:00', 'OUT', 1000);
    await other.salary((await other.worker()).id, '2026-11', '2026-12-11', 10);
  }

  // ─── FIGURES ────────────────────────────────────────────────────────────

  describe('figures', () => {
    let report: any;
    beforeAll(async () => {
      const r = await get(PERIOD, owner, companyId);
      expect(r.status).toBe(200);
      report = r.body;
    });

    it('compares the period with the same number of days before it', () => {
      expect(report.period).toEqual({
        from: '2026-12-10',
        to: '2026-12-12',
        days: 3,
      });
      expect(report.kpis).toEqual({
        revenue: { current: 2650, prev: 400 },
        profit: { current: 1300, prev: 195 },
        bills: { current: 5, prev: 1 },
        customers: { current: 2, prev: 1 },
        deliveries: { current: 1, prev: 1 },
      });
    });

    it('puts bills and costs on their India business day', () => {
      expect(report.trend).toEqual([
        {
          date: '2026-12-10',
          revenue: 1000,
          orders: 1,
          cost: 340,
          profit: 660,
        },
        {
          date: '2026-12-11',
          revenue: 1450,
          orders: 3,
          cost: 750,
          profit: 700,
        },
        { date: '2026-12-12', revenue: 200, orders: 1, cost: 260, profit: -60 },
      ]);
    });

    it('counts petty cash spent, and salaries with the advance they return', () => {
      expect(report.expense).toEqual([
        { category: 'Salary', amount: 750 },
        { category: 'Fuel', amount: 300 },
        { category: 'Rent', amount: 200 },
        { category: 'Petty cash', amount: 100 },
      ]);
    });

    it('shares an event discount over its products', () => {
      expect(report.products).toMatchObject([
        { product: 'Can', unitsSold: 21, revenue: 2040, prevRevenue: 400 },
        { product: 'Bottle', unitsSold: 8, revenue: 560, prevRevenue: 0 },
      ]);
    });

    it('lists the best customers with what they owe now', () => {
      const lastOrder = '2026-12-11';
      expect(report.topCustomers).toMatchObject([
        { name: 'Shop', orders: 2, revenue: 1500, outstanding: 300, lastOrder },
        { name: 'Home', orders: 1, revenue: 900, outstanding: 0, lastOrder },
      ]);
    });

    it('splits income by where the bill came from', () => {
      expect(report.income).toEqual([
        { category: 'Counter bills', amount: 1250 },
        { category: 'Event orders', amount: 900 },
        { category: 'Delivery bills', amount: 500 },
      ]);
    });

    it('shows a failed attempt apart from pending', () => {
      expect(report.delivery).toEqual([
        { status: 'DELIVERED', count: 1 },
        { status: 'PENDING', count: 1 },
        { status: 'FAILED', count: 1 },
        { status: 'CANCELLED', count: 1 },
      ]);
    });

    it('adds up GST by rate and by type of buyer', () => {
      const none = { cgst: 0, sgst: 0, igst: 0 };
      expect(report.gst).toEqual({
        rates: [
          {
            ...none,
            rate: 18,
            bills: 1,
            taxable: 1000,
            cgst: 90,
            sgst: 90,
            tax: 180,
          },
          { ...none, rate: 5, bills: 1, taxable: 500, igst: 25, tax: 25 },
          { ...none, rate: 0, bills: 3, taxable: 1150, tax: 0 },
        ],
        registered: { bills: 2, taxable: 1500, tax: 205 },
        unregistered: { bills: 0, taxable: 0, tax: 0 },
      });
    });

    it('is all zeros for a period without records', async () => {
      const { body } = await get(
        { dateFrom: '2020-01-01', dateTo: '2020-01-02' },
        owner,
        companyId,
      );
      expect(body.kpis.profit).toEqual({ current: 0, prev: 0 });
      expect(body.trend).toHaveLength(2);
      expect(body.expense).toEqual([]);
    });
  });

  // ─── ACCESS ─────────────────────────────────────────────────────────────

  describe('access', () => {
    it("never mixes in another company's records", async () => {
      const { body } = await get(PERIOD, owner, otherCompanyId);
      expect(body.kpis.revenue.current).toBe(7777);
      expect(body.kpis.profit.current).toBe(7777 - 5000 - 1000 - 10);
    });

    it('is for the Super Admin only', async () => {
      expect((await get(PERIOD, undefined, companyId)).status).toBe(401);
      expect((await get(PERIOD, admin, companyId)).status).toBe(403);
      expect((await get(PERIOD, owner)).status).toBe(400); // no company chosen
    });

    it.each([
      ['no dates', {}],
      ['one date', { dateFrom: '2026-12-10' }],
      ['not a date', { dateFrom: 'x', dateTo: 'y' }],
      ['30 February', { dateFrom: '2026-02-30', dateTo: '2026-03-02' }],
      ['backwards', { dateFrom: '2026-12-12', dateTo: '2026-12-10' }],
      ['over 400 days', { dateFrom: '2025-01-01', dateTo: '2026-12-10' }],
    ])('refuses %s', async (_, query) => {
      expect((await get(query, owner, companyId)).status).toBe(400);
    });
  });
});

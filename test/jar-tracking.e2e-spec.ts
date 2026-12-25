/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { CompanyType, PrismaClient, Role } from '@prisma/client';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { CustomersService } from '../src/customers/customers.service';
import { addDays } from '../src/dashboard/sales-trend-buckets';
import { todayIST } from '../src/delivery-orders/delivery-time';
import { JarTrackingModule } from '../src/jar-tracking/jar-tracking.module';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

// Real HTTP calls. They save rows, so they only run on a throwaway database:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json jar-tracking
const url = process.env.TEST_DATABASE_URL;
const SECRET = 'e2e-secret';
const TODAY = todayIST();
const ago = (days: number) => addDays(TODAY, -days);

(url ? describe : describe.skip)('Jar tracking API', () => {
  let app: INestApplication<App>;
  let db: PrismaClient;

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
        JarTrackingModule,
      ],
      providers: [JwtStrategy],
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
  });
  afterAll(async () => {
    await app.close();
    await db.$disconnect();
  });

  /** A user of the company, and a small client that calls the API as them. */
  async function login(companyId: string, role: Role) {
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
    const call =
      (method: 'get' | 'post' | 'patch' | 'delete') =>
      (path: string, body?: object) => {
        const r = request(app.getHttpServer())
          [method](`/jar-tracking${path}`)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Company-Id', companyId);
        return body ? r.send(body) : r;
      };
    return {
      userId: user.id,
      get: call('get'),
      post: call('post'),
      patch: call('patch'),
      del: call('delete'),
    };
  }

  /** A company with one customer and `stock` jars bought 60 days ago. */
  async function plant(stock = 100, type: CompanyType = 'WATER_PLANT') {
    const { id: companyId } = await db.company.create({
      data: { name: 'Jars', type },
    });
    const customer = async (name: string) =>
      (
        await db.customer.create({
          data: {
            name,
            companyId,
            customerCode: randomUUID(),
            phone: randomUUID(),
          },
        })
      ).id;
    const admin = await login(companyId, 'ADMIN');
    const customerId = await customer('Deva');
    const save = (...entries: object[]) => admin.post('/entries', { entries });
    const visit = (date: string, given: number, collected: number) => ({
      type: 'visit',
      date,
      given,
      collected,
      customerId,
    });
    if (stock)
      await save({ type: 'added', date: ago(60), quantity: stock }).expect(201);
    return {
      ...admin,
      companyId,
      customerId,
      customer,
      save,
      visit,
      totals: async () => (await admin.get('/overview')).body.totals,
      row: async () =>
        (await admin.get('/customers')).body.find(
          (c: { id: string }) => c.id === customerId,
        ),
    };
  }

  it('moves jars between plant and customer without losing any', async () => {
    const p = await plant();
    await p.save(p.visit(ago(1), 10, 0)).expect(201);
    await p.save(p.visit(TODAY, 5, 8)).expect(201);
    await p
      .save({
        type: 'damaged',
        date: TODAY,
        quantity: 2,
        customerId: p.customerId,
      })
      .expect(201);
    await p.save({ type: 'lost', date: TODAY, quantity: 1 }).expect(201);
    expect(await p.totals()).toEqual({
      owned: 97,
      inPlant: 92,
      withCustomers: 5,
      damaged: 2,
      lost: 1,
    });
    expect(await p.row()).toMatchObject({
      held: 5,
      status: 'ok',
      daysWaiting: 0,
      lastGiven: { date: TODAY, count: 5 },
      lastCollected: { date: TODAY, count: 8 },
    });
  });

  it('saves given and collected on different days together, or not at all', async () => {
    const p = await plant();
    await p.save(p.visit(ago(5), 5, 0), p.visit(TODAY, 0, 5)).expect(201);
    expect((await p.row()).held).toBe(0);
    await p.save(p.visit(ago(5), 5, 0), p.visit(TODAY, 0, 6)).expect(409);
    expect((await p.row()).held).toBe(0);
    const history = await p.get(`/customers/${p.customerId}/entries`);
    expect(history.body.map((e: { balance: number }) => e.balance)).toEqual([
      0, 5,
    ]);
  });

  it("refuses jars that aren't there", async () => {
    const p = await plant(10);
    const tooMany = await p.save(p.visit(TODAY, 11, 0)).expect(409);
    expect(tooMany.body).toMatchObject({
      where: 'plant',
      message: expect.stringContaining('Only 10 jars in the plant'),
    });
    await p.save(p.visit(ago(3), 4, 0)).expect(201);
    const tooFew = await p.save(p.visit(TODAY, 0, 5)).expect(409);
    expect(tooFew.body).toMatchObject({
      where: 'customer',
      message: 'Deva has only 4 jars',
    });
    // They have 4 now, but had none on that day
    const early = await p.save(p.visit(ago(9), 0, 4)).expect(409);
    expect(early.body.message).toContain('on that date');
  });

  it('never gives the same jars out twice at the same moment', async () => {
    const p = await plant(10);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => p.save(p.visit(TODAY, 6, 0))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(await p.totals()).toMatchObject({ inPlant: 4, withCustomers: 6 });
  });

  it('works out overdue, over limit and the waiting clock', async () => {
    const p = await plant();
    await p.save(p.visit(ago(20), 10, 0)).expect(201);
    expect(await p.row()).toMatchObject({ status: 'overdue', daysWaiting: 20 });
    // More jars don't restart the clock; a pickup does
    await p.save(p.visit(ago(2), 5, 0)).expect(201);
    expect(await p.row()).toMatchObject({ status: 'overdue', daysWaiting: 20 });
    await p.save(p.visit(ago(1), 0, 1)).expect(201);
    expect(await p.row()).toMatchObject({ status: 'ok', daysWaiting: 1 });

    const limit = `/customers/${p.customerId}/limit`;
    await p.patch(limit, { jarLimit: 13 }).expect(200);
    expect((await p.row()).status).toBe('high');
    await p.patch(limit, { jarLimit: null }).expect(200);
    expect((await p.row()).status).toBe('ok');
    await p.patch(limit, { jarLimit: 0 }).expect(400);
    await p.patch(limit, {}).expect(400);
  });

  it('undoes an entry on delete, unless later entries need it', async () => {
    const p = await plant(10);
    await p.save(p.visit(ago(2), 5, 0)).expect(201);
    await p.save(p.visit(TODAY, 0, 3)).expect(201);
    const { data } = (await p.get('/entries')).body;
    const [collected, given, bought] = data;
    await p.del(`/entries/${given.id}`).expect(409);
    await p.del(`/entries/${bought.id}`).expect(409);
    await p.del(`/entries/${collected.id}`).expect(200);
    await p.del(`/entries/${given.id}`).expect(200);
    expect(await p.totals()).toMatchObject({ inPlant: 10, withCustomers: 0 });
    await p.del(`/entries/${given.id}`).expect(404);
  });

  it('filters and pages the history', async () => {
    const p = await plant();
    const boy = await login(p.companyId, 'DELIVERY_BOY');
    await p
      .save({ ...p.visit(ago(1), 3, 0), driverId: boy.userId, notes: 'Gate 2' })
      .expect(201);
    await p.save(p.visit(TODAY, 0, 1)).expect(201);
    const count = async (query: string) =>
      (await p.get(`/entries?${query}`).expect(200)).body.pagination.total;
    expect(await count('')).toBe(3);
    expect(await count('type=visit')).toBe(2);
    expect(await count('search=deva')).toBe(2);
    expect(await count('search=gate')).toBe(1);
    expect(await count(`dateFrom=${ago(1)}&dateTo=${ago(1)}`)).toBe(1);
    const page2 = (await p.get('/entries?limit=1&page=2')).body.data;
    expect(page2).toMatchObject([
      { place: 'Deva', driver: 'Test DELIVERY_BOY', given: 3, type: 'visit' },
    ]);
    const { drivers, daily } = (await p.get('/overview')).body;
    expect(drivers).toMatchObject([{ visits: 1, given: 3, collected: 0 }]);
    expect(daily).toHaveLength(14);
    expect(daily[13]).toEqual({ date: TODAY, given: 0, collected: 1 });
  });

  it('rejects bad input', async () => {
    const p = await plant();
    const bad = [
      p.visit(addDays(TODAY, 1), 1, 0),
      p.visit('2026-02-31', 1, 0),
      p.visit(TODAY, 0, 0),
      p.visit(TODAY, -1, 0),
      p.visit(TODAY, 1.5, 0),
      { type: 'visit', date: TODAY, given: 1 },
      { type: 'stolen', date: TODAY, quantity: 1 },
      { type: 'added', date: TODAY },
      { ...p.visit(TODAY, 1, 0), driverId: p.userId }, // not a delivery boy
    ];
    for (const entry of bad) await p.save(entry).expect(400);
    await p.save().expect(400);
  });

  it('keeps companies and roles apart', async () => {
    const p = await plant();
    const other = await plant();
    await other
      .save({ ...other.visit(TODAY, 1, 0), customerId: p.customerId })
      .expect(404);
    await other.get(`/customers/${p.customerId}/entries`).expect(404);
    await other
      .patch(`/customers/${p.customerId}/limit`, { jarLimit: 1 })
      .expect(404);
    const [mine] = (await p.get('/entries')).body.data;
    await other.del(`/entries/${mine.id}`).expect(404);

    const staff = await login(p.companyId, 'STAFF');
    await staff.get('/overview').expect(200);
    await staff.del(`/entries/${mine.id}`).expect(403);
    const boy = await login(p.companyId, 'DELIVERY_BOY');
    await boy.get('/overview').expect(403);

    const beverage = await plant(0, 'BEVERAGE');
    await beverage
      .save({ type: 'added', date: TODAY, quantity: 1 })
      .expect(400);
  });

  it("won't delete a customer who still has jars, and keeps their history", async () => {
    const p = await plant();
    const customers = new CustomersService(db as unknown as PrismaService);
    await p.save(p.visit(ago(1), 2, 0)).expect(201);
    await expect(customers.remove(p.customerId, p.companyId)).rejects.toThrow(
      'still has 2 jars',
    );
    await p.save(p.visit(TODAY, 0, 2)).expect(201);
    await customers.remove(p.customerId, p.companyId);
    expect((await p.get('/entries')).body.data[0].place).toBe(
      'Deleted customer',
    );
    expect(await p.totals()).toMatchObject({ owned: 100, inPlant: 100 });
  });
});

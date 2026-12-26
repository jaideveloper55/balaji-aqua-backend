/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { PrismaClient, Role } from '@prisma/client';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { addDays } from '../src/dashboard/sales-trend-buckets';
import { dayToDate, todayIST } from '../src/delivery-orders/delivery-time';
import { DeliveryRoutesModule } from '../src/delivery-routes/delivery-routes.module';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

// Real HTTP calls. They save rows, so they only run on a throwaway database:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json delivery-routes
const url = process.env.TEST_DATABASE_URL;
const SECRET = 'e2e-secret';
const TODAY = todayIST();

(url ? describe : describe.skip)('Delivery routes API', () => {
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
        ScheduleModule.forRoot(),
        PassportModule,
        PrismaModule,
        DeliveryRoutesModule,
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

  async function login(companyId: string, role: Role) {
    const { id } = await db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        password: 'unused',
        firstName: 'Test',
        lastName: role,
        role,
        userCompanies: { create: { companyId } },
      },
    });
    const token = new JwtService({ secret: SECRET }).sign({ sub: id });
    const call =
      (method: 'get' | 'post' | 'patch' | 'delete') =>
      (path: string, body?: object) => {
        const r = request(app.getHttpServer())
          [method](path)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Company-Id', companyId);
        return body ? r.send(body) : r;
      };
    return {
      id,
      get: call('get'),
      post: call('post'),
      patch: call('patch'),
      del: call('delete'),
    };
  }

  /** A company with three customers, two delivery boys and a product in stock. */
  async function plant() {
    const { id: companyId } = await db.company.create({
      data: { name: 'Routes', type: 'WATER_PLANT' },
    });
    const customer = async (name: string, status: 'ACTIVE' | 'INACTIVE') =>
      (
        await db.customer.create({
          data: {
            name,
            status,
            companyId,
            city: 'Chennai',
            customerCode: randomUUID(),
            phone: randomUUID(),
          },
        })
      ).id;
    const [a, b, c] = [
      await customer('A', 'ACTIVE'),
      await customer('B', 'ACTIVE'),
      await customer('C', 'ACTIVE'),
    ];
    const category = await db.category.create({
      data: { name: 'Water', slug: randomUUID(), companyId },
    });
    const product = await db.product.create({
      data: {
        name: 'Can',
        sku: randomUUID(),
        unit: 'PCS',
        basePrice: 30,
        stock: 1000,
        companyId,
        categoryId: category.id,
      },
    });
    const staff = await login(companyId, 'STAFF');
    const boy = await login(companyId, 'DELIVERY_BOY');
    const boy2 = await login(companyId, 'DELIVERY_BOY');

    const order = async (customerId: string, more: object = {}) =>
      (
        await staff
          .post('/delivery-orders', {
            customerId,
            deliveryDate: TODAY,
            items: [{ productId: product.id, quantity: 1 }],
            ...more,
          })
          .expect(201)
      ).body;
    const route = async (
      name: string,
      customerIds: string[],
      assignedToId?: string,
    ) =>
      (
        await staff
          .post('/delivery-routes', { name, customerIds, assignedToId })
          .expect(201)
      ).body;
    const read = async (id: string) =>
      (await staff.get(`/delivery-orders/${id}`).expect(200)).body;
    const boyOf = async (id: string) => (await read(id)).assignedTo?.id ?? null;
    return {
      companyId,
      a,
      b,
      c,
      staff,
      boy,
      boy2,
      customer,
      order,
      route,
      read,
      boyOf,
    };
  }

  it('saves a route with its stops in order, and edits it', async () => {
    const p = await plant();
    const r = await p.route('  Morning ', [p.b, p.a], p.boy.id);
    expect(r).toMatchObject({
      name: 'Morning',
      assignedTo: { id: p.boy.id, name: 'Test DELIVERY_BOY' },
      ordersMoved: 0,
    });
    expect(r.stops[0]).toMatchObject({ name: 'B', area: 'Chennai' });

    const edited = await p.staff
      .patch(`/delivery-routes/${r.id}`, { customerIds: [p.a, p.c, p.b] })
      .expect(200);
    expect(edited.body.stops.map((s: { name: string }) => s.name)).toEqual([
      'A',
      'C',
      'B',
    ]);
    expect(edited.body.assignedTo.id).toBe(p.boy.id); // left out = unchanged
    const list = await p.staff.get('/delivery-routes').expect(200);
    expect(list.body).toHaveLength(1);
  });

  it('refuses wrong input', async () => {
    const p = await plant();
    const other = await plant();
    const r = await p.route('Morning', [p.a]);
    const post = (body: object) => p.staff.post('/delivery-routes', body);
    await post({ name: 'morning', customerIds: [p.a] }).expect(409);
    await post({ name: '  ', customerIds: [p.a] }).expect(400);
    await post({ name: 'X', customerIds: [] }).expect(400);
    await post({ name: 'X', customerIds: [p.a, p.a] }).expect(400);
    await post({ name: 'X', customerIds: [other.a] }).expect(400);
    await post({
      name: 'X',
      customerIds: [p.a],
      assignedToId: other.boy.id,
    }).expect(400);
    // Its own name is fine; another company can't touch the route
    await p.staff
      .patch(`/delivery-routes/${r.id}`, { name: 'MORNING' })
      .expect(200);
    await other.staff
      .patch(`/delivery-routes/${r.id}`, { name: 'Hacked' })
      .expect(404);
    await other.staff.del(`/delivery-routes/${r.id}`).expect(404);
    await p.boy.get('/delivery-routes').expect(403);
  });

  it('lists only active customers for the form', async () => {
    const p = await plant();
    await p.customer('Closed shop', 'INACTIVE');
    const { body } = await p.staff.get('/delivery-routes/customers');
    expect(body.map((c: { name: string }) => c.name)).toEqual(['A', 'B', 'C']);
  });

  it('saves the same name only once when two people add it together', async () => {
    const p = await plant();
    const add = () =>
      p.staff.post('/delivery-routes', { name: 'Same', customerIds: [p.a] });
    const codes = (await Promise.all([add(), add(), add()])).map(
      (r) => r.status,
    );
    expect(codes.sort()).toEqual([201, 409, 409]);
  });

  it("shows each order's route, and filters by it", async () => {
    const p = await plant();
    const [oa, ob, oc] = [
      await p.order(p.a),
      await p.order(p.b),
      await p.order(p.c),
    ];
    expect(oa.routes).toEqual([]);
    const r1 = await p.route('R1', [p.b, p.a]);
    const r2 = await p.route('R2', [p.c]);

    expect((await p.read(oa.id)).routes).toEqual([
      { id: r1.id, name: 'R1', stop: 2, stopCount: 2 },
    ]);

    // Moved by hand: this order only
    const moved = await p.staff
      .patch(`/delivery-orders/${ob.id}`, { routeId: r2.id })
      .expect(200);
    expect(moved.body.routes).toEqual([
      { id: r2.id, name: 'R2', stop: 0, stopCount: 1 },
    ]);

    const ids = async (routeId: string) => {
      const { body } = await p.staff.get(`/delivery-orders?routeId=${routeId}`);
      expect(body.counts.all).toBe(body.data.length);
      return body.data.map((o: { id: string }) => o.id).sort();
    };
    expect(await ids(r1.id)).toEqual([oa.id]);
    expect(await ids(r2.id)).toEqual([ob.id, oc.id].sort());

    // No route, then back to the usual one
    const patch = async (routeId: string | null) =>
      (await p.staff.patch(`/delivery-orders/${ob.id}`, { routeId })).body
        .routes;
    expect(await patch(null)).toEqual([]);
    expect((await patch(r1.id))[0].stop).toBe(1);
    const row = await db.deliveryOrder.findUnique({ where: { id: ob.id } });
    expect(row).toMatchObject({ routeId: null, routePicked: false });

    // Another company's route
    const other = await plant();
    const theirs = await other.route('Theirs', [other.a]);
    await p.staff
      .patch(`/delivery-orders/${ob.id}`, { routeId: theirs.id })
      .expect(400);
  });

  it('gives a route its orders when the delivery boy changes', async () => {
    const p = await plant();
    const free = await p.order(p.a);
    const byHand = await p.order(p.b, { assignedToId: p.boy2.id });
    const later = await p.order(p.a, { deliveryDate: addDays(TODAY, 2) });
    const elsewhere = await p.order(p.c);
    const cancelled = await p.order(p.a);
    await p.staff
      .post(`/delivery-orders/${cancelled.id}/cancel`, { reason: 'Closed' })
      .expect(200);
    const old = await p.order(p.a);
    await db.deliveryOrder.update({
      where: { id: old.id },
      data: { deliveryDate: dayToDate(addDays(TODAY, -1)) },
    });

    const r = await p.route('R1', [p.a, p.b], p.boy.id);
    expect(r.ordersMoved).toBe(2);
    expect(await p.boyOf(free.id)).toBe(p.boy.id);
    expect(await p.boyOf(later.id)).toBe(p.boy.id);
    expect(await p.boyOf(byHand.id)).toBe(p.boy2.id); // chosen by hand: stays
    for (const o of [elsewhere, cancelled, old])
      expect(await p.boyOf(o.id)).toBeNull();

    // A new boy takes over from the old one; a rename moves nothing
    const patch = async (body: object) =>
      (await p.staff.patch(`/delivery-routes/${r.id}`, body).expect(200)).body
        .ordersMoved;
    expect(await patch({ assignedToId: p.boy2.id })).toBe(2);
    expect(await p.boyOf(free.id)).toBe(p.boy2.id);
    expect(await patch({ name: 'Renamed' })).toBe(0);
    // A new stop brings its waiting order
    expect(await patch({ customerIds: [p.a, p.b, p.c] })).toBe(1);
    expect(await p.boyOf(elsewhere.id)).toBe(p.boy2.id);
  });

  it('frees the orders when a route loses its delivery boy', async () => {
    const p = await plant();
    const o = await p.order(p.a);
    const r = await p.route('R1', [p.a], p.boy.id);
    await p.staff
      .patch(`/delivery-routes/${r.id}`, { assignedToId: null })
      .expect(200)
      .expect((res) => expect(res.body.ordersMoved).toBe(1));
    expect(await p.boyOf(o.id)).toBeNull();
  });

  it('leaves hand-picked delivery boys alone on a route with nobody', async () => {
    const p = await plant();
    const o = await p.order(p.a, { assignedToId: p.boy.id });
    const free = await p.order(p.b);
    const r = await p.route('R1', [p.a]);
    expect(r.ordersMoved).toBe(0);
    const { body } = await p.staff
      .patch(`/delivery-routes/${r.id}`, { customerIds: [p.a, p.b] })
      .expect(200);
    expect(body.ordersMoved).toBe(0);
    expect(await p.boyOf(o.id)).toBe(p.boy.id);
    expect(await p.boyOf(free.id)).toBeNull();
  });

  it('gives nothing to a delivery boy whose account is switched off', async () => {
    const p = await plant();
    const o = await p.order(p.b);
    const r = await p.route('R1', [p.a], p.boy.id);
    await db.user.update({
      where: { id: p.boy.id },
      data: { isActive: false },
    });
    const { body } = await p.staff
      .patch(`/delivery-routes/${r.id}`, { customerIds: [p.a, p.b] })
      .expect(200);
    expect(body).toMatchObject({ assignedTo: null, ordersMoved: 0 });
    expect(await p.boyOf(o.id)).toBeNull();
  });

  it("follows the first route when a customer is on two, and the order's own route", async () => {
    const p = await plant();
    const usual = await p.order(p.a);
    const first = await p.route('First', [p.a]);
    const second = await p.route('Second', [p.a, p.b], p.boy.id);
    expect(second.ordersMoved).toBe(0);
    const picked = await p.order(p.a, { routeId: second.id });
    expect(picked.routes).toMatchObject([{ name: 'Second', stop: 1 }]);
    expect((await p.read(usual.id)).routes).toHaveLength(2);

    await p.staff
      .patch(`/delivery-routes/${first.id}`, { assignedToId: p.boy2.id })
      .expect(200);
    expect(await p.boyOf(usual.id)).toBe(p.boy2.id);
    expect(await p.boyOf(picked.id)).toBeNull();
  });

  it('keeps orders when a route is deleted', async () => {
    const p = await plant();
    await p.route('Usual', [p.a]);
    const extra = await p.route('Extra', [p.b]);
    const o = await p.order(p.a, { routeId: extra.id });
    await p.staff.del(`/delivery-routes/${extra.id}`).expect(200);
    expect((await p.read(o.id)).routes).toMatchObject([{ name: 'Usual' }]);
  });

  it('books an order once when the app sends it twice', async () => {
    const p = await plant();
    const clientRequestId = randomUUID();
    const [x, y] = await Promise.all([
      p.order(p.a, { clientRequestId }),
      p.order(p.a, { clientRequestId }),
    ]);
    const again = await p.order(p.a, { clientRequestId });
    expect([y.id, again.id]).toEqual([x.id, x.id]);
    // Stock is held once too
    const { reserved } = await db.product.findFirstOrThrow({
      where: { companyId: p.companyId },
    });
    expect(reserved).toBe(1);
    // Web orders send no id and never clash
    const web = [await p.order(p.a), await p.order(p.a)];
    expect(web[0].id).not.toBe(web[1].id);
  });
});

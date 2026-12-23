/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { CompanyType, PrismaClient, Role } from '@prisma/client';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { addDays } from '../src/dashboard/sales-trend-buckets';
import { todayIST } from '../src/delivery-orders/delivery-time';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { ProductionModule } from '../src/production/production.module';

// Real HTTP calls through the real guards and validation. They save rows, so
// they only run against a throwaway database that is given on purpose:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json production
const url = process.env.TEST_DATABASE_URL;
const SECRET = 'e2e-secret';
const TODAY = todayIST();
const YEAR = TODAY.slice(0, 4);

const SAFE = { tds: 85, ph: 7.2, temperature: 24, hardness: 65, chlorine: 0.2 };

(url ? describe : describe.skip)('Production API', () => {
  let app: INestApplication<App>;
  let db: PrismaClient;
  let n = 0;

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
        ProductionModule,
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

  /** A fresh company and user, and a small client that calls the API as them. */
  async function plant(
    type: CompanyType = 'BEVERAGE',
    role: Role = 'ADMIN',
    companyId?: string,
  ) {
    n++;
    companyId ??= (await db.company.create({ data: { name: `P${n}`, type } }))
      .id;
    const user = await db.user.create({
      data: {
        email: `${Date.now()}-${n}@example.test`,
        password: 'unused',
        firstName: 'Test',
        lastName: 'User',
        role,
        userCompanies: { create: { companyId } },
      },
    });
    const token = new JwtService({ secret: SECRET }).sign({ sub: user.id });
    const call =
      (method: 'get' | 'post' | 'patch' | 'delete') =>
      (path: string, body?: object) => {
        const r = request(app.getHttpServer())
          [method](`/production${path}`)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Company-Id', companyId);
        return body ? r.send(body) : r;
      };
    return {
      companyId,
      user,
      get: call('get'),
      post: call('post'),
      patch: call('patch'),
      del: call('delete'),
    };
  }
  type Plant = Awaited<ReturnType<typeof plant>>;

  const input = (over: object = {}) => ({
    date: TODAY,
    product: '20L Jar',
    shift: 'morning',
    operator: 'Ramesh Kumar',
    targetUnits: 500,
    inputLitres: 10000,
    ...over,
  });
  const start = async (p: Plant, over: object = {}) =>
    (await p.post('/batches', input(over)).expect(201)).body;
  const finished = async (p: Plant, over: object = {}) => {
    const b = await start(p, over);
    return (await p.post(`/batches/${b.id}/complete`).expect(200)).body;
  };
  const check = (batchNo: string, over: object = {}) => ({
    ...SAFE,
    batchNo,
    date: TODAY,
    inspector: 'Dr. Anand',
    ...over,
  });

  // ─── Batches ─────────────────────────────────────────────────────────────

  it('starts a batch in the shape the screen uses', async () => {
    const p = await plant();
    const b = await start(p, {
      batchNo: ' batch-x1 ',
      costs: { rawWater: 5000, electricity: 1000.5 },
      remarks: '',
    });
    expect(b).toMatchObject({
      batchNo: 'BATCH-X1',
      date: TODAY,
      shift: 'morning',
      productCategory: 'jar',
      status: 'in_progress',
      quality: 'pending',
      producedUnits: 0,
      inputLitres: 10000,
      totalCost: 6000.5,
      costPerUnit: 12,
      endTime: null,
      remarks: null,
      qualityCheckCount: 0,
    });
    expect(b.startTime).toMatch(/^\d{2}:\d{2}$/);
  });

  it("accepts the form's own values, results included", async () => {
    const p = await plant();
    await start(p, {
      batchNo: 'B1',
      totalCost: 900,
      producedUnits: 0,
      wastageUnits: 0,
      outputLitres: 0,
      remarks: '',
    });
  });

  it('numbers batches per company and year, ignoring custom numbers', async () => {
    const p = await plant();
    const next = async () => (await p.get('/batches/next-number')).body.batchNo;
    expect(await next()).toBe(`BATCH-${YEAR}-0001`);
    await start(p, { batchNo: `BATCH-${YEAR}-0142` });
    await start(p, { batchNo: `BATCH-${YEAR}-0900A` });
    await start(p, { batchNo: 'SPECIAL-9999' });
    expect(await next()).toBe(`BATCH-${YEAR}-0143`);
    expect((await start(p)).batchNo).toBe(`BATCH-${YEAR}-0143`);
  });

  it('gives different numbers to batches started at the same moment', async () => {
    const p = await plant();
    const made = await Promise.all([1, 2, 3, 4].map(() => start(p)));
    expect(new Set(made.map((b) => b.batchNo)).size).toBe(4);
  });

  it('rejects a used number on create and on edit', async () => {
    const p = await plant();
    await start(p, { batchNo: 'A1' });
    await p.post('/batches', input({ batchNo: 'a1' })).expect(409);
    const b = await start(p, { batchNo: 'A2' });
    await p.patch(`/batches/${b.id}`, { batchNo: 'A1' }).expect(409);
    await p.patch(`/batches/${b.id}`, { batchNo: 'A2' }).expect(200);
  });

  it.each([
    ['too little water', { inputLitres: 9999 }],
    ['more out than in', { outputLitres: 10001 }],
    ['unknown product', { product: '5L Can' }],
    ['unknown shift', { shift: 'noon' }],
    ['a day that does not exist', { date: '2026-02-31' }],
    ['blank operator', { operator: '   ' }],
    ['fractional target', { targetUnits: 1.5 }],
    ['negative cost', { costs: { labor: -1 } }],
    [
      'total that differs from the split',
      { costs: { labor: 5 }, totalCost: 6 },
    ],
    ['a status set by hand', { status: 'completed' }],
  ])('rejects %s', async (_name, over) => {
    const p = await plant();
    await p.post('/batches', input(over)).expect(400);
  });

  it('edits only what is sent, and keeps the cost split adding up', async () => {
    const p = await plant();
    const b = await start(p, {
      costs: { rawWater: 100, labor: 200 },
      remarks: 'Check the seal',
    });
    const edited = (
      await p
        .patch(`/batches/${b.id}`, { producedUnits: 100, totalCost: 500 })
        .expect(200)
    ).body;
    expect(edited).toMatchObject({
      batchNo: b.batchNo,
      operator: 'Ramesh Kumar',
      remarks: 'Check the seal',
      producedUnits: 100,
      totalCost: 500,
      costPerUnit: 5,
    });
    expect(edited.costs).toMatchObject({
      rawWater: 100,
      labor: 200,
      others: 200,
    });
    const cleared = await p.patch(`/batches/${b.id}`, { remarks: '' });
    expect(cleared.body.remarks).toBeNull();
    // Still running, so the water must cover the new target
    await p.patch(`/batches/${b.id}`, { targetUnits: 501 }).expect(400);
  });

  it('completes with sensible defaults, or with the results sent', async () => {
    const p = await plant();
    expect(await finished(p, { inputLitres: 10500 })).toMatchObject({
      status: 'completed',
      quality: 'pending',
      producedUnits: 500,
      outputLitres: 10000,
      endTime: expect.any(String),
    });
    const b = await start(p, { totalCost: 21450 });
    const done = await p
      .post(`/batches/${b.id}/complete`, {
        producedUnits: 487,
        wastageUnits: 13,
      })
      .expect(200);
    expect(done.body).toMatchObject({
      producedUnits: 487,
      wastageUnits: 13,
      outputLitres: 9740,
      costPerUnit: 44.05,
    });
    await p.post(`/batches/${b.id}/complete`).expect(409);
    // A finished run may have used less water than planned
    await p
      .patch(`/batches/${b.id}`, { inputLitres: 9800, outputLitres: 9740 })
      .expect(200);
  });

  it('halts with a reason and resumes', async () => {
    const p = await plant();
    const b = await start(p);
    await p.post(`/batches/${b.id}/resume`).expect(409);
    await p.post(`/batches/${b.id}/halt`, {}).expect(400);
    const halted = await p
      .post(`/batches/${b.id}/halt`, { reason: 'RO membrane failure' })
      .expect(200);
    expect(halted.body).toMatchObject({
      status: 'halted',
      haltReason: 'RO membrane failure',
      endTime: expect.any(String),
    });
    await p.post(`/batches/${b.id}/complete`).expect(409);
    const running = await p.post(`/batches/${b.id}/resume`).expect(200);
    expect(running.body).toMatchObject({
      status: 'in_progress',
      endTime: null,
    });
  });

  it('filters, searches, sorts and pages the list', async () => {
    const p = await plant();
    await start(p, { batchNo: 'L1', totalCost: 100, shift: 'night' });
    await finished(p, { batchNo: 'L2', totalCost: 5000, operator: 'Priya' });
    await start(p, { batchNo: 'L3', date: addDays(TODAY, -3), totalCost: 900 });
    const nos = async (q: string) =>
      (await p.get(`/batches?${q}`).expect(200)).body.data.map(
        (b: { batchNo: string }) => b.batchNo,
      );
    expect(await nos('')).toEqual(['L2', 'L1', 'L3']);
    expect(await nos('status=completed&quality=pending')).toEqual(['L2']);
    expect(await nos('shift=night')).toEqual(['L1']);
    expect(await nos('search=priya')).toEqual(['L2']);
    expect(await nos(`dateTo=${addDays(TODAY, -1)}`)).toEqual(['L3']);
    expect(await nos('sortBy=costPerUnit&sortOrder=asc')).toEqual([
      'L1',
      'L3',
      'L2',
    ]);
    const page = (await p.get('/batches?limit=2&page=2').expect(200)).body;
    expect(page.data).toHaveLength(1);
    expect(page.pagination).toEqual({
      page: 2,
      limit: 2,
      total: 3,
      totalPages: 2,
    });
    await p.get('/batches?status=done').expect(400);
    await p.get('/batches?dateFrom=2026-12-02&dateTo=2026-12-01').expect(400);
  });

  it('exports the filtered batches as CSV', async () => {
    const p = await plant();
    await start(p, { batchNo: 'E1', operator: '=cmd()' });
    await finished(p, { batchNo: 'E2' });
    const res = await p.get('/batches/export?status=in_progress').expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain(
      `production_${TODAY}.csv`,
    );
    expect(res.text).toContain('E1');
    expect(res.text).toContain("'=cmd()");
    expect(res.text).not.toContain('E2');
  });

  // ─── Quality checks ──────────────────────────────────────────────────────

  it('works out the result and updates the batch', async () => {
    const p = await plant();
    const b = await finished(p, { batchNo: 'Q1' });
    const quality = async () =>
      (await p.get(`/batches/${b.id}`).expect(200)).body.quality;

    const pass = await p.post('/quality-checks', check('q1')).expect(201);
    expect(pass.body).toMatchObject({ batchNo: 'Q1', result: 'pass', ph: 7.2 });
    expect(await quality()).toBe('pass');

    const fail = await p
      .post('/quality-checks', check('Q1', { tds: 180 }))
      .expect(201);
    expect(fail.body.result).toBe('fail');
    expect(await quality()).toBe('fail');

    // An older test entered late doesn't replace the newest result
    await p
      .post('/quality-checks', check('Q1', { date: addDays(TODAY, -1) }))
      .expect(201);
    expect(await quality()).toBe('fail');

    const fixed = await p
      .patch(`/quality-checks/${fail.body.id}`, { tds: 90 })
      .expect(200);
    expect(fixed.body).toMatchObject({ result: 'pass', hardness: 65 });
    expect(await quality()).toBe('pass');

    await p.patch(`/quality-checks/${pass.body.id}`, { ph: 9 }).expect(200);
    const gone = await p.del(`/quality-checks/${fail.body.id}`).expect(200);
    expect(gone.body.batchQuality).toBe('fail');
    expect(await quality()).toBe('fail');
  });

  it('moves a check to another batch and corrects both', async () => {
    const p = await plant();
    const a = await finished(p, { batchNo: 'M1' });
    const b = await finished(p, { batchNo: 'M2' });
    await start(p, { batchNo: 'M3' });
    const c = (await p.post('/quality-checks', check('M1')).expect(201)).body;
    await p.patch(`/quality-checks/${c.id}`, { batchNo: 'M3' }).expect(409);
    await p.patch(`/quality-checks/${c.id}`, { batchNo: 'M2' }).expect(200);
    expect((await p.get(`/batches/${a.id}`)).body.quality).toBe('pending');
    expect((await p.get(`/batches/${b.id}`)).body.quality).toBe('pass');
  });

  it('keeps checks linked when a batch is renamed, removes them when deleted', async () => {
    const p = await plant();
    const b = await finished(p, { batchNo: 'R1' });
    await p.post('/quality-checks', check('R1')).expect(201);
    await p.patch(`/batches/${b.id}`, { batchNo: 'R2' }).expect(200);
    const list = async (q = '') =>
      (await p.get(`/quality-checks${q}`).expect(200)).body;
    expect((await list('?batchNo=r2&result=pass')).data).toHaveLength(1);
    expect((await p.get(`/batches/${b.id}`)).body.qualityCheckCount).toBe(1);
    await p.del(`/batches/${b.id}`).expect(200);
    expect((await list()).pagination.total).toBe(0);
    await p.get(`/batches/${b.id}`).expect(404);
  });

  it('rejects checks that make no sense', async () => {
    const p = await plant();
    await start(p, { batchNo: 'N1' });
    await finished(p, { batchNo: 'N2' });
    const post = (body: object) => p.post('/quality-checks', body);
    await post(check('N1')).expect(409); // still running
    await post(check('NOPE')).expect(404);
    await post(check('N2', { ph: 15 })).expect(400);
    await post(check('N2', { ph: undefined })).expect(400);
    await post(check('N2', { date: addDays(TODAY, 1) })).expect(400);
    await post(check('N2', { result: 'pass' })).expect(400); // server decides
  });

  // ─── Overview ────────────────────────────────────────────────────────────

  it('adds up the overview', async () => {
    const p = await plant();
    const done = await start(p, {
      inputLitres: 10000,
      costs: { rawWater: 1000, chemicals: 947 },
    });
    await p.post(`/batches/${done.id}/complete`, {
      producedUnits: 487,
      wastageUnits: 13,
    });
    // Running: counts as output and cost, but not in the ratios
    await start(p, { producedUnits: 10, outputLitres: 200, totalCost: 500 });
    const stopped = await start(p, { date: addDays(TODAY, -40) });
    await p.post(`/batches/${stopped.id}/halt`, { reason: 'Power cut' });

    const o = (await p.get('/overview').expect(200)).body;
    expect(o.stats).toEqual({
      totalProductionToday: 9940,
      totalUnitsToday: 497,
      avgCostPerLitre: 0.2,
      efficiencyPct: 97.4,
      wastagePct: 2.6,
      monthlyProduction: 9940,
      activeBatches: 1,
      haltedBatches: 1,
      pendingQualityChecks: 1,
      totalBatches: 3,
      totalQualityChecks: 0,
    });
    expect(o.costBreakdown).toEqual({
      rawWater: 1000,
      electricity: 0,
      labor: 0,
      packaging: 0,
      chemicals: 947,
      maintenance: 0,
      others: 500,
    });
    expect(o.trends).toHaveLength(7);
    expect(o.trends[0]).toEqual({
      date: addDays(TODAY, -6),
      production: 0,
      cost: 0,
      efficiency: 0,
    });
    expect(o.trends[6]).toEqual({
      date: TODAY,
      production: 9940,
      cost: 2447,
      efficiency: 97.4,
    });
    expect((await p.get('/overview?days=30')).body.trends).toHaveLength(30);
  });

  it('returns zeros, not errors, for a plant with no batches', async () => {
    const p = await plant();
    const o = (await p.get('/overview').expect(200)).body;
    expect(o.stats.efficiencyPct).toBe(0);
    expect(o.stats.avgCostPerLitre).toBe(0);
  });

  // ─── Access ──────────────────────────────────────────────────────────────

  it('keeps each company to its own data', async () => {
    const mine = await plant();
    const other = await plant();
    const b = await finished(mine, { batchNo: 'S1' });
    const c = (await mine.post('/quality-checks', check('S1'))).body;
    await other.get(`/batches/${b.id}`).expect(404);
    await other.patch(`/batches/${b.id}`, { operator: 'X' }).expect(404);
    await other.post(`/batches/${b.id}/halt`, { reason: 'xxx' }).expect(404);
    await other.del(`/batches/${b.id}`).expect(404);
    await other.post('/quality-checks', check('S1')).expect(404);
    await other.patch(`/quality-checks/${c.id}`, { ph: 7 }).expect(404);
    await other.del(`/quality-checks/${c.id}`).expect(404);
    expect((await other.get('/batches')).body.pagination.total).toBe(0);
    await start(other, { batchNo: 'S1' }); // numbers are per company
  });

  it('works for both plant types, and checks the role and the login', async () => {
    const admin = await plant();
    const b = await finished(admin);
    const staff = await plant('BEVERAGE', 'STAFF', admin.companyId);
    const boy = await plant('BEVERAGE', 'DELIVERY_BOY', admin.companyId);
    await staff.get(`/batches/${b.id}`).expect(200);
    await staff.del(`/batches/${b.id}`).expect(403);
    await boy.get('/batches').expect(403);
    const water = await plant('WATER_PLANT');
    await water.post('/batches', input()).expect(201);
    await request(app.getHttpServer()).get('/production/batches').expect(401);
  });

  it('keeps the batch when the user who made it is deleted', async () => {
    const p = await plant();
    const admin = await plant('BEVERAGE', 'ADMIN', p.companyId);
    const b = await start(p);
    await db.user.delete({ where: { id: p.user.id } });
    await admin.get(`/batches/${b.id}`).expect(200);
  });
});

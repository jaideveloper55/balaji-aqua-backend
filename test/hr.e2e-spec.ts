/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { PrismaClient, Role } from '@prisma/client';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { addDays } from '../src/dashboard/sales-trend-buckets';
import { todayIST } from '../src/delivery-orders/delivery-time';
import { workingDaysIn } from '../src/hr/attendance-math';
import { HrModule } from '../src/hr/hr.module';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';

// Real HTTP calls. They save rows, so they only run on a throwaway database:
//   TEST_DATABASE_URL=postgresql://... npx jest --config test/jest-e2e.json hr
const url = process.env.TEST_DATABASE_URL;
const SECRET = 'e2e-secret';
const TODAY = todayIST();

// November 2026 is over and has 25 working days: 25,000 a month is 1,000 a day
const MONTH = '2026-11';
const [MON, TUE, WED, THU, FRI] = [2, 3, 4, 5, 6].map((d) => `2026-11-0${d}`);
const SUNDAY = '2026-11-15';

let phones = 0;
const nextPhone = () => `9${String(++phones).padStart(9, '0')}`;

(url ? describe : describe.skip)('HR API', () => {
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
        HrModule,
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

  type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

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
    return (method: Method, path: string, body?: object) => {
      const r = request(app.getHttpServer())
        [method](path)
        .set('Authorization', `Bearer ${token}`)
        .set('X-Company-Id', companyId);
      return body ? r.send(body) : r;
    };
  }

  /** An empty company with its Super Admin, and shortcuts for what most tests need. */
  async function plant() {
    const { id: companyId } = await db.company.create({
      data: { name: 'HR', type: 'WATER_PLANT' },
    });
    const call = await login(companyId, Role.SUPER_ADMIN);
    const ok = async (method: Method, path: string, body?: object) => {
      const r = await call(method, path, body);
      if (r.status >= 300)
        throw new Error(`${path}: ${JSON.stringify(r.body)}`);
      return r.body;
    };
    /** Expects a refusal, and gives its message. */
    const no = async (
      status: number,
      method: Method,
      path: string,
      body?: object,
    ) => {
      const r = await call(method, path, body);
      expect({ status: r.status, body: r.body }).toMatchObject({ status });
      return String(r.body.message);
    };
    const worker = (over: object = {}) => ({
      name: 'Suresh Murugan',
      phone: nextPhone(),
      job: 'helper',
      joinedOn: '2024-01-01',
      payType: 'monthly',
      payRate: 25000,
      ...over,
    });
    const mark = (date: string, id: string, status: string | null) =>
      ok('put', '/attendance', {
        date,
        employeeIds: [id],
        mark: status && { status },
      });
    const payRow = async (id: string, month = MONTH) =>
      (await ok('get', `/salary?month=${month}`)).rows.find(
        (r: any) => r.employee.id === id,
      );
    return {
      companyId,
      call,
      ok,
      no,
      worker,
      mark,
      payRow,
      hire: (over?: object) => ok('post', '/employees', worker(over)),
      get: (id: string) => ok('get', `/employees/${id}`),
      /** Present on every working day of November. */
      fullMonth: (id: string) =>
        db.attendanceMark.createMany({
          data: workingDaysIn('2026-11-01', '2026-11-30').map((d) => ({
            employeeId: id,
            companyId,
            date: new Date(d),
            status: 'PRESENT' as const,
            checkIn: '09:00',
          })),
        }),
      leave: (id: string, from: string, to: string, type = 'casual') =>
        ok('post', '/leaves', {
          employeeId: id,
          type,
          from,
          to,
          reason: 'Family function',
        }),
      overtime: (id: string, date: string, hours = 2) =>
        ok('post', '/attendance/overtime', {
          employeeId: id,
          date,
          hours,
          reason: 'Late order',
        }),
      pay: (id: string, amount: number, month = MONTH) =>
        ok('post', '/salary/payments', {
          month,
          payments: [{ employeeId: id, mode: 'cash', amount }],
        }),
    };
  }

  // ─── EMPLOYEES ──────────────────────────────────────────────────────────

  describe('employees', () => {
    it('adds a worker with only the required fields', async () => {
      const { hire } = await plant();
      expect(await hire({ job: 'driver' })).toMatchObject({
        code: 'EMP-001',
        job: 'driver',
        designation: 'Driver',
        department: 'delivery',
        workType: 'full_time',
        payType: 'monthly',
        payRate: 25000,
        hra: 0,
        pf: false,
        leftOn: null,
        leaveBalance: 0,
        leaveTill: null,
        documentProblem: '4 documents missing',
      });
    });

    it('gives every worker their own code, also when added at the same time', async () => {
      const { hire, ok } = await plant();
      await Promise.all(Array.from({ length: 8 }, () => hire()));
      const codes = (await ok('get', '/employees')).map((e: any) => e.code);
      expect(codes).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `EMP-00${n}`));
    });

    it('refuses a phone number that is taken, also in a race', async () => {
      const { call, hire, no, worker } = await plant();
      const first = await hire({ name: 'Kumar' });
      const other = await hire();
      const same = { phone: first.phone };
      expect(await no(409, 'post', '/employees', worker(same))).toBe(
        'Kumar already has this number',
      );
      expect(await no(409, 'patch', `/employees/${other.id}`, same)).toBe(
        'Kumar already has this number',
      );
      const phone = nextPhone();
      const race = await Promise.all(
        [1, 2, 3].map(() => call('post', '/employees', worker({ phone }))),
      );
      expect(race.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    });

    it('masks bank and ID numbers in the list, not for the edit form', async () => {
      const { hire, ok, get } = await plant();
      const numbers = {
        bankAccount: '000011112222',
        ifsc: 'ABCD0123456',
        aadhaar: '111122223333',
        pan: 'ABCDE1234F',
      };
      const { id } = await hire({ ...numbers, pan: 'abcde1234f' });
      expect(await get(id)).toMatchObject(numbers);
      const [listed] = await ok('get', '/employees');
      expect(listed).toMatchObject({
        bankAccount: '•••• 2222',
        aadhaar: '•••• 3333',
        pan: '•••• 234F',
      });
    });

    it('changes only what is sent; "" and null clear', async () => {
      const { hire, ok, get } = await plant();
      const { id } = await hire({ email: 'a@example.com', address: 'Kovai' });
      await ok('patch', `/employees/${id}`, { payRate: 26000.5, email: '' });
      await ok('patch', `/employees/${id}`, { address: null });
      expect(await get(id)).toMatchObject({
        name: 'Suresh Murugan',
        payRate: 26000.5,
        email: null,
        address: null,
      });
    });

    it('keeps the title and vehicle in step with the position', async () => {
      const { hire, ok } = await plant();
      const e = await hire({ job: 'driver', vehicle: 'TN 09 AB 1234' });
      const path = `/employees/${e.id}`;
      expect(await ok('patch', path, { job: 'manager' })).toMatchObject({
        designation: 'Manager',
        department: 'admin',
        vehicle: null,
      });
      expect(
        await ok('patch', path, { designation: 'Plant Head' }),
      ).toMatchObject({ designation: 'Plant Head', job: 'manager' });
    });

    it('marks someone as left and brings them back', async () => {
      const { hire, ok, no } = await plant();
      const path = `/employees/${(await hire({ joinedOn: MON })).id}`;
      expect(await ok('patch', path, { leftOn: FRI })).toMatchObject({
        leftOn: FRI,
      });
      expect(await ok('patch', path, { leftOn: null })).toMatchObject({
        leftOn: null,
      });
      expect(await no(400, 'patch', path, { leftOn: '2026-10-31' })).toBe(
        'They joined after this day',
      );
      await no(400, 'patch', path, { leftOn: addDays(TODAY, 1) });
      expect((await ok('get', path)).leftOn).toBeNull(); // nothing was saved
    });

    it('checks fields that belong together, whichever side is sent', async () => {
      const { hire, ok, no } = await plant();
      const path = `/employees/${(await hire({ job: 'driver' })).id}`;
      await no(400, 'patch', path, { bankAccount: '000011112222' });
      await no(400, 'patch', path, { licence: 'TN09 20190012345' });
      await ok('patch', path, {
        bankAccount: '000011112222',
        ifsc: 'abcd0123456',
      });
      await no(400, 'patch', path, { ifsc: null });
      expect(await ok('get', path)).toMatchObject({
        ifsc: 'ABCD0123456',
        licence: null,
      });
    });

    it.each([
      ['name', '   '],
      ['name', null],
      ['phone', '12345'],
      ['job', 'pilot'],
      ['workType', null],
      ['payType', 'weekly'],
      ['payRate', 0],
      ['payRate', null],
      ['joinedOn', '2026-02-30'],
      ['joinedOn', null],
      ['dob', addDays(TODAY, 1)],
      ['pf', null],
      ['hra', -1],
      ['email', 'nobody'],
      ['aadhaar', '1234'],
      ['pan', 'ABC'],
      ['ifsc', 'ABCD'],
      ['upiId', 'suresh'],
      ['leaveBalance', 1.5],
      ['salary', 100], // no such field
    ])('refuses %s = %p on add and on change', async (field, value) => {
      const { hire, no, worker } = await plant();
      const { id } = await hire();
      await no(400, 'post', '/employees', worker({ [field]: value }));
      await no(400, 'patch', `/employees/${id}`, { [field]: value });
    });
  });

  // ─── LEAVE ──────────────────────────────────────────────────────────────

  describe('leave', () => {
    it('counts working days and waits for approval', async () => {
      const { hire, leave } = await plant();
      const { id } = await hire({ leaveBalance: 12 });
      // Saturday to Tuesday, with a Sunday in between
      expect(await leave(id, '2026-11-14', '2026-11-17')).toMatchObject({
        status: 'pending',
        days: 3,
        usedDays: 0,
        employee: { code: 'EMP-001', leaveBalance: 12 },
      });
    });

    it('approving marks the days off and takes them from the balance; undo gives back', async () => {
      const { hire, leave, mark, ok, get } = await plant();
      const { id } = await hire({ leaveBalance: 12 });
      await mark(MON, id, 'present');
      await mark(TUE, id, 'absent');
      const { id: leaveId } = await leave(id, MON, WED);
      const path = `/leaves/${leaveId}/status`;
      const marks = async () => {
        const { rows } = await ok('get', `/attendance?month=${MONTH}`);
        return Object.entries(rows[0].marks).map(([d, m]: any) => [
          d,
          m.status,
          m.note,
        ]);
      };

      // Worked on Monday, so only two days are leave
      expect(await ok('patch', path, { status: 'approved' })).toMatchObject({
        usedDays: 2,
        employee: { leaveBalance: 10 },
      });
      expect(await marks()).toEqual([
        [MON, 'present', null],
        [TUE, 'leave', 'Family function'],
        [WED, 'leave', 'Family function'],
      ]);

      await ok('patch', path, { status: 'pending' });
      expect((await get(id)).leaveBalance).toBe(12);
      expect(await marks()).toEqual([[MON, 'present', null]]);
    });

    it('counts the days once, however often it is approved', async () => {
      const { hire, leave, ok, get } = await plant();
      const { id } = await hire({ leaveBalance: 1 });
      const { id: leaveId } = await leave(id, MON, WED);
      await Promise.all(
        [1, 2, 3].map(() =>
          ok('patch', `/leaves/${leaveId}/status`, { status: 'approved' }),
        ),
      );
      expect((await get(id)).leaveBalance).toBe(-2); // took 2 too many
    });

    it('does not touch the balance for unpaid leave', async () => {
      const { hire, leave, ok } = await plant();
      const { id } = await hire({ leaveBalance: 12 });
      const { id: leaveId } = await leave(id, MON, TUE, 'unpaid');
      expect(
        await ok('patch', `/leaves/${leaveId}/status`, { status: 'approved' }),
      ).toMatchObject({ usedDays: 0, employee: { leaveBalance: 12 } });
    });

    it('allows one leave for a day, unless the other was rejected', async () => {
      const { hire, leave, ok, no } = await plant();
      const { id } = await hire();
      const first = await leave(id, MON, WED);
      const again = {
        employeeId: id,
        type: 'sick',
        from: WED,
        to: THU,
        reason: 'Fever',
      };
      expect(await no(409, 'post', '/leaves', again)).toBe(
        'Already has leave on 2 Nov – 4 Nov 2026',
      );
      const path = `/leaves/${first.id}/status`;
      await ok('patch', path, { status: 'rejected' });
      await ok('post', '/leaves', again);
      await no(409, 'patch', path, { status: 'approved' }); // Wednesday is taken now
    });

    it('refuses dates that make no sense', async () => {
      const { hire, no } = await plant();
      const { id } = await hire({ joinedOn: MON });
      const ask = (from: string, to: string) =>
        no(400, 'post', '/leaves', {
          employeeId: id,
          type: 'casual',
          from,
          to,
          reason: 'x',
        });
      expect(await ask(SUNDAY, SUNDAY)).toBe('These are all days off already');
      expect(await ask(TUE, MON)).toBe('The last day is before the first day');
      expect(await ask('2026-10-30', TUE)).toBe(
        'Suresh Murugan was not on the staff on 30 Oct 2026',
      );
      await ask('2026-11-31', '2026-12-02');
      await ask(MON, '2028-01-01');
    });

    it('shows who is on leave today, and lists waiting ones first', async () => {
      const { hire, leave, ok, get } = await plant();
      const { id } = await hire();
      const till = addDays(TODAY, 6);
      const now = await leave(id, addDays(TODAY, -6), till);
      expect((await get(id)).leaveTill).toBeNull();
      await ok('patch', `/leaves/${now.id}/status`, { status: 'approved' });
      expect((await get(id)).leaveTill).toBe(till);
      const old = await leave(id, MON, TUE);
      const list = await ok('get', '/leaves');
      expect(list.map((l: any) => l.id)).toEqual([old.id, now.id]);
    });
  });

  // ─── ATTENDANCE ─────────────────────────────────────────────────────────

  describe('attendance', () => {
    /** The saved marks without the worker's id. */
    const only = (body: any) =>
      body.marks.map(({ status, checkIn, checkOut, note }: any) => ({
        status,
        checkIn,
        checkOut,
        note,
      }));

    it('fills in the usual times and keeps the ones sent', async () => {
      const { hire, ok, mark } = await plant();
      const { id } = await hire();
      const none = { checkIn: null, checkOut: null, note: null };
      expect(only(await mark(MON, id, 'present'))).toEqual([
        { ...none, status: 'present', checkIn: '09:00' },
      ]);
      expect(only(await mark(MON, id, 'half_day'))).toEqual([
        { ...none, status: 'half_day', checkIn: '09:00', checkOut: '13:00' },
      ]);
      expect(only(await mark(MON, id, 'absent'))).toEqual([
        { ...none, status: 'absent' },
      ]);
      const late = {
        status: 'present',
        checkIn: '10:20',
        checkOut: null,
        note: 'Bus was late',
      };
      const sent = { date: MON, employeeIds: [id], mark: late };
      expect(only(await ok('put', '/attendance', sent))).toEqual([late]);

      const { rows } = await ok('get', `/attendance?month=${MONTH}`);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        employee: { id, code: 'EMP-001' },
        present: 1,
        late: 1,
        unmarked: 24,
        daysWorked: 1,
        percent: 100,
        marks: { [MON]: late },
      });
      await mark(MON, id, null);
      const after = await ok('get', `/attendance?month=${MONTH}`);
      expect(after.rows[0].marks).toEqual({});
    });

    it('marks the rest present, and undo removes only those', async () => {
      const { hire, ok, mark } = await plant();
      const ids = [
        (await hire()).id,
        (await hire()).id,
        (await hire()).id,
      ] as string[];
      await mark(MON, ids[1], 'absent');
      const { marks } = await ok('put', '/attendance', {
        date: MON,
        employeeIds: ids,
        mark: { status: 'present' },
        onlyUnmarked: true,
      });
      const saved = marks.map((m: any) => m.employeeId);
      expect(saved.sort()).toEqual([ids[0], ids[2]].sort());
      await ok('put', '/attendance', {
        date: MON,
        employeeIds: saved,
        mark: null,
      });
      const { rows } = await ok('get', `/attendance?month=${MONTH}`);
      expect(rows.map((r: any) => r.marks[MON]?.status)).toEqual([
        undefined,
        'absent',
        undefined,
      ]);
    });

    it('lists only who was on the staff that month', async () => {
      const { hire, ok } = await plant();
      await hire({ name: 'Joined later', joinedOn: '2026-12-01' });
      const left = await hire({ name: 'Left before' });
      await ok('patch', `/employees/${left.id}`, { leftOn: '2026-10-31' });
      const last = await hire({ name: 'Left on the first' });
      await ok('patch', `/employees/${last.id}`, { leftOn: '2026-11-01' });
      const { rows } = await ok('get', `/attendance?month=${MONTH}`);
      expect(rows.map((r: any) => r.employee.name)).toEqual([
        'Left on the first',
      ]);
    });

    it('refuses marks that cannot be true', async () => {
      const { hire, no, ok } = await plant();
      const { id } = await hire({ joinedOn: MON });
      const put = (status: number, over: object) =>
        no(status, 'put', '/attendance', {
          date: MON,
          employeeIds: [id],
          mark: { status: 'present' },
          ...over,
        });
      const tomorrow = addDays(TODAY, 1);
      expect(await put(400, { date: tomorrow })).toBe(
        'Only leave can be marked for a day still to come',
      );
      await ok('put', '/attendance', {
        date: tomorrow,
        employeeIds: [id],
        mark: { status: 'leave' },
      });
      expect(await put(400, { date: '2026-11-01' })).toBe(
        'Suresh Murugan was not on the staff on 1 Nov 2026',
      );
      await put(400, {
        mark: { status: 'present', checkIn: '10:00', checkOut: '09:30' },
      });
      await put(400, { mark: { status: 'present', checkIn: '25:00' } });
      await put(400, { mark: { status: 'late' } });
      await put(400, { mark: undefined });
      await put(400, { employeeIds: [] });
      await put(400, { employeeIds: [id, id] });
      await put(404, { employeeIds: [id, 'nobody'] });
    });
  });

  // ─── OVERTIME ───────────────────────────────────────────────────────────

  describe('overtime', () => {
    it('pays by the kind of day', async () => {
      const { hire, overtime, ok } = await plant();
      const { id } = await hire({ payRate: 24000 }); // 100 an hour
      await overtime(id, MON, 2.5);
      await overtime(id, '2026-11-08', 1); // Diwali
      await overtime(id, SUNDAY, 1);
      const list = await ok('get', `/attendance/overtime?month=${MONTH}`);
      expect(
        list.map((o: any) => [o.date, o.kind, o.times, o.amount, o.status]),
      ).toEqual([
        [SUNDAY, 'weekoff', 2, 200, 'pending'],
        ['2026-11-08', 'holiday', 2.5, 250, 'pending'],
        [MON, 'regular', 1.5, 375, 'pending'],
      ]);
      expect(await ok('get', '/attendance/overtime?month=2026-10')).toEqual([]);
    });

    it('refuses hours that cannot be true, and "paid" by hand', async () => {
      const { hire, overtime, no } = await plant();
      const { id } = await hire({ joinedOn: MON });
      const add = (over: object) =>
        no(400, 'post', '/attendance/overtime', {
          employeeId: id,
          date: MON,
          hours: 2,
          reason: 'x',
          ...over,
        });
      await add({ hours: 0 });
      await add({ hours: 12.5 });
      await add({ reason: ' ' });
      await add({ date: addDays(TODAY, 1) });
      await add({ date: '2026-11-01' });
      const { id: entry } = await overtime(id, MON);
      await no(400, 'patch', `/attendance/overtime/${entry}/status`, {
        status: 'paid',
      });
    });
  });

  // ─── SALARY ─────────────────────────────────────────────────────────────

  describe('salary', () => {
    it('works the pay out from everything on record', async () => {
      const p = await plant();
      const { id } = await p.hire({ payRate: 24000, hra: 2000, pf: true });
      await p.fullMonth(id);
      await p.mark(MON, id, 'absent');
      await p.mark(TUE, id, null);
      await p.mark(WED, id, null);
      const paid = await p.leave(id, TUE, TUE, 'sick');
      const unpaid = await p.leave(id, WED, WED, 'unpaid');
      for (const l of [paid, unpaid]) {
        await p.ok('patch', `/leaves/${l.id}/status`, { status: 'approved' });
      }
      const extra = await p.overtime(id, THU, 2);
      await p.overtime(id, FRI, 5); // waiting, so not paid
      await p.ok('patch', `/attendance/overtime/${extra.id}/status`, {
        status: 'approved',
      });
      await p.ok('put', '/salary/adjustments', {
        employeeId: id,
        month: MONTH,
        bonus: 500,
        cut: 200,
        note: 'Diwali',
      });
      await p.ok('post', '/salary/advances', {
        employeeId: id,
        type: 'loan',
        amount: 15000,
        monthly: 1000,
        startMonth: MONTH,
        givenOn: '2026-10-20',
        reason: 'Medical',
      });

      const row = await p.payRow(id);
      expect(row).toMatchObject({
        payment: null,
        adjustment: { bonus: 500, cut: 200, note: 'Diwali' },
        slip: {
          workingDays: 25,
          daysWorked: 22,
          paidLeave: 1,
          unpaidDays: 2,
          gross: 24000 + 2000 + 300 + 500,
        },
      });
      expect(row.slip.deductions.map((d: any) => [d.label, d.amount])).toEqual([
        ['Days not worked', 1920], // 2 × 960
        ['Provident fund', 2650], // 12% of 22,080
        ['Other cut', 200],
        ['Company loan', 1000],
      ]);
      expect(row.slip.net).toBe(26800 - 5770);
    });

    it('freezes the slip when paid, and undo opens everything again', async () => {
      const p = await plant();
      const { id } = await p.hire({
        payRate: 24000,
        bankAccount: '000011112222',
        ifsc: 'ABCD0123456',
      });
      await p.fullMonth(id);
      const { id: entry } = await p.overtime(id, MON, 2);
      const entryPath = `/attendance/overtime/${entry}/status`;
      await p.ok('patch', entryPath, { status: 'approved' });
      await p.ok('post', '/salary/advances', {
        employeeId: id,
        type: 'salary',
        amount: 5000,
        startMonth: MONTH,
        givenOn: MON,
      });
      const advance = async () =>
        (await p.ok('get', `/salary/advances?employeeId=${id}`))[0];
      const entryNow = async () =>
        (await p.ok('get', `/attendance/overtime?month=${MONTH}`))[0];

      const [row] = await p.pay(id, 19300);
      expect(row).toMatchObject({
        payment: { mode: 'cash', paidOn: TODAY },
        employee: { bankAccount: '•••• 2222', ifsc: 'ABCD0123456' },
        slip: { net: 19300 },
      });
      expect(await advance()).toMatchObject({ returned: 5000, owed: 0 });

      // A raise, an absence and leaving the job change nothing that is paid
      await p.ok('patch', `/employees/${id}`, {
        payRate: 48000,
        leftOn: '2026-10-31',
      });
      await p.ok('patch', `/employees/${id}`, { leftOn: null });
      await p.mark(TUE, id, 'absent');
      expect((await p.payRow(id)).slip).toEqual(row.slip);
      expect(await entryNow()).toMatchObject({
        status: 'paid',
        hourlyRate: 100,
        amount: 300,
      });

      await p.ok('delete', `/salary/payments/${row.payment.id}`);
      const open = await p.payRow(id);
      expect(open.payment).toBeNull();
      expect(open.slip.net).toBe(48000 - 1920 + 600 - 5000);
      expect(await advance()).toMatchObject({ returned: 0, owed: 5000 });
      expect(await entryNow()).toMatchObject({
        status: 'approved',
        hourlyRate: 200,
      });
      await p.no(404, 'delete', `/salary/payments/${row.payment.id}`);
    });

    it('keeps someone who was paid on the list, even if their dates change', async () => {
      const p = await plant();
      const { id } = await p.hire();
      await p.pay(id, 25000);
      await p.ok('patch', `/employees/${id}`, { leftOn: '2026-10-31' });
      expect((await p.payRow(id)).payment).not.toBeNull();
    });

    it('pays everyone or no one, and only the amount that was shown', async () => {
      const p = await plant();
      const [a, b] = [await p.hire(), await p.hire({ name: 'Kumar' })];
      const pay = (amountB: number) => ({
        month: MONTH,
        payments: [
          { employeeId: a.id, mode: 'upi', amount: 25000 },
          { employeeId: b.id, mode: 'cash', amount: amountB },
        ],
      });
      await p.mark(MON, b.id, 'absent');
      expect(await p.no(409, 'post', '/salary/payments', pay(25000))).toBe(
        'The pay of Kumar is ₹24,000 now. Check it and try again.',
      );
      expect((await p.payRow(a.id)).payment).toBeNull();
      expect(await p.ok('post', '/salary/payments', pay(24000))).toHaveLength(
        2,
      );
      expect(await p.no(409, 'post', '/salary/payments', pay(24000))).toBe(
        'Suresh Murugan is already paid for November 2026',
      );
    });

    it('never pays twice when two people click at the same time', async () => {
      const p = await plant();
      const { id } = await p.hire();
      const clicks = await Promise.all(
        [1, 2, 3, 4].map(() =>
          p.call('post', '/salary/payments', {
            month: MONTH,
            payments: [{ employeeId: id, mode: 'cash', amount: 25000 }],
          }),
        ),
      );
      expect(clicks.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
      expect(await db.salaryPayment.count({ where: { employeeId: id } })).toBe(
        1,
      );
    });

    it('closes a paid month for changes that would not be paid', async () => {
      const p = await plant();
      const { id } = await p.hire();
      const waiting = await p.overtime(id, MON);
      await p.pay(id, 25000);
      const message =
        'Suresh Murugan is already paid for November 2026. Mark it as not paid first.';
      const path = `/attendance/overtime/${waiting.id}/status`;
      const advance = { employeeId: id, amount: 100, startMonth: MONTH };
      const refused: [Method, string, object?][] = [
        [
          'put',
          '/salary/adjustments',
          { employeeId: id, month: MONTH, bonus: 5, cut: 0, note: 'x' },
        ],
        [
          'post',
          '/attendance/overtime',
          { employeeId: id, date: TUE, hours: 1, reason: 'x' },
        ],
        ['patch', path, { status: 'approved' }],
        [
          'post',
          '/salary/advances',
          { ...advance, type: 'salary', givenOn: MON },
        ],
        [
          'get',
          `/salary/advances/preview?employeeId=${id}&amount=100&startMonth=${MONTH}`,
        ],
      ];
      for (const call of refused)
        expect(await p.no(409, ...call)).toBe(message);
      await p.ok('patch', path, { status: 'rejected' }); // it can still be cleared away
    });

    it('checks a bonus or cut', async () => {
      const p = await plant();
      const { id } = await p.hire();
      const put = { employeeId: id, month: MONTH, bonus: 0, cut: 0, note: 'x' };
      const path = '/salary/adjustments';
      expect(await p.no(400, 'put', path, { ...put, cut: 25001 })).toBe(
        'Only ₹25,000 can be cut',
      );
      expect(await p.no(400, 'put', path, { ...put, bonus: 5, note: '' })).toBe(
        'Write the reason, it shows on the payslip',
      );
      await p.no(400, 'put', path, { ...put, bonus: 10.5 });
      await p.no(400, 'put', path, { ...put, month: '2023-12' }); // not hired yet
      expect((await p.payRow(id)).adjustment).toBeNull();

      expect(
        (await p.ok('put', path, { ...put, bonus: 1000, cut: 26000 })).slip.net,
      ).toBe(0);
      expect(
        (await p.ok('put', path, { ...put, note: undefined })).adjustment,
      ).toBeNull();
    });

    it('does not pay a month that has not started, or someone not there', async () => {
      const p = await plant();
      const { id } = await p.hire();
      const pay = (month: string) => ({
        month,
        payments: [{ employeeId: id, mode: 'cash', amount: 25000 }],
      });
      const next = addDays(`${TODAY.slice(0, 7)}-28`, 7).slice(0, 7);
      expect(await p.no(400, 'post', '/salary/payments', pay(next))).toMatch(
        'has not started yet',
      );
      expect(await p.no(400, 'post', '/salary/payments', pay('2023-12'))).toBe(
        'Suresh Murugan was not on the staff in December 2023',
      );
      await p.no(400, 'get', '/salary?month=2026-13');
      await p.no(400, 'get', '/salary');
    });

    it('goes back to the first month with a payment or a mark', async () => {
      const p = await plant();
      const { id } = await p.hire();
      const first = async () =>
        (await p.ok('get', `/salary?month=${MONTH}`)).firstMonth;
      expect(await first()).toBe(TODAY.slice(0, 7));
      await p.mark(MON, id, 'present');
      expect(await first()).toBe(MONTH);
      await p.pay(id, 25000, '2026-09');
      expect(await first()).toBe('2026-09');
    });
  });

  // ─── ADVANCES AND LOANS ─────────────────────────────────────────────────

  describe('advances', () => {
    const base = { startMonth: '2026-10', givenOn: '2026-10-05' };

    it('returns a loan month by month', async () => {
      const p = await plant();
      const { id } = await p.hire();
      await p.ok('post', '/salary/advances', {
        ...base,
        employeeId: id,
        type: 'loan',
        amount: 5000,
        monthly: 3000,
        reason: 'Medical',
      });
      await p.pay(id, 22000, '2026-10');
      await p.pay(id, 23000, '2026-11'); // only 2,000 was left
      expect((await p.payRow(id, '2026-12')).slip.net).toBe(25000);
      const [loan] = await p.ok('get', '/salary/advances');
      expect(loan).toMatchObject({
        returned: 5000,
        owed: 0,
        employee: { code: 'EMP-001' },
      });
      await p.no(409, 'delete', `/salary/advances/${loan.id}`);
    });

    it('previews what one salary can return', async () => {
      const p = await plant();
      const { id } = await p.hire();
      const preview = (amount: number) =>
        p.ok(
          'get',
          `/salary/advances/preview?employeeId=${id}&amount=${amount}&startMonth=2026-10`,
        );
      expect(await preview(2000)).toEqual({
        cut: 2000,
        waits: 0,
        leftToPay: 23000,
      });
      expect(await preview(30000)).toEqual({
        cut: 25000,
        waits: 5000,
        leftToPay: 0,
      });
      expect(await p.ok('get', '/salary/advances')).toEqual([]);
    });

    it('checks the form, and deletes one entered by mistake', async () => {
      const p = await plant();
      const { id } = await p.hire();
      const loan = {
        ...base,
        employeeId: id,
        type: 'loan',
        amount: 5000,
        monthly: 1000,
        reason: 'Medical',
      };
      const add = (over: object) =>
        p.no(400, 'post', '/salary/advances', { ...loan, ...over });
      expect(await add({ monthly: undefined })).toBe('Enter the monthly cut');
      expect(await add({ monthly: 5001 })).toBe(
        'The monthly cut is more than the loan',
      );
      expect(await add({ reason: '' })).toBe('Write the reason');
      await add({ amount: 0 });
      await add({ givenOn: addDays(TODAY, 1) });
      await add({ startMonth: '2026-10-01' });
      const { id: advanceId } = await p.ok('post', '/salary/advances', loan);
      await p.ok('delete', `/salary/advances/${advanceId}`);
      expect(await p.ok('get', '/salary/advances')).toEqual([]);
    });
  });

  // ─── ACCESS ─────────────────────────────────────────────────────────────

  describe('access', () => {
    const pages = [
      '/employees',
      '/leaves',
      `/attendance?month=${MONTH}`,
      `/attendance/overtime?month=${MONTH}`,
      `/salary?month=${MONTH}`,
      '/salary/advances',
    ];

    it('is for the Super Admin only', async () => {
      const { companyId } = await plant();
      for (const role of [Role.ADMIN, Role.STAFF, Role.DELIVERY_BOY]) {
        const call = await login(companyId, role);
        for (const page of pages)
          expect((await call('get', page)).status).toBe(403);
      }
      for (const page of pages) {
        await request(app.getHttpServer()).get(page).expect(401);
      }
    });

    it("never shows or changes another company's staff", async () => {
      const [mine, theirs] = [await plant(), await plant()];
      const { id } = await theirs.hire();
      const leave = await theirs.leave(id, MON, MON);
      const entry = await theirs.overtime(id, MON);
      const advance = await theirs.ok('post', '/salary/advances', {
        employeeId: id,
        type: 'salary',
        amount: 100,
        startMonth: '2026-12',
        givenOn: MON,
      });
      const [{ payment }] = await theirs.pay(id, 25000);
      const calls: [Method, string, object?][] = [
        ['get', `/employees/${id}`],
        ['patch', `/employees/${id}`, { name: 'x' }],
        [
          'post',
          '/leaves',
          { employeeId: id, type: 'sick', from: TUE, to: TUE, reason: 'x' },
        ],
        ['patch', `/leaves/${leave.id}/status`, { status: 'approved' }],
        ['put', '/attendance', { date: MON, employeeIds: [id], mark: null }],
        [
          'post',
          '/attendance/overtime',
          { employeeId: id, date: MON, hours: 1, reason: 'x' },
        ],
        [
          'patch',
          `/attendance/overtime/${entry.id}/status`,
          { status: 'rejected' },
        ],
        [
          'put',
          '/salary/adjustments',
          { employeeId: id, month: MONTH, bonus: 1, cut: 0, note: 'x' },
        ],
        [
          'post',
          '/salary/payments',
          {
            month: '2026-10',
            payments: [{ employeeId: id, mode: 'cash', amount: 25000 }],
          },
        ],
        ['delete', `/salary/payments/${payment.id}`],
        [
          'get',
          `/salary/advances/preview?employeeId=${id}&amount=1&startMonth=2026-10`,
        ],
        ['delete', `/salary/advances/${advance.id}`],
      ];
      for (const call of calls) await mine.no(404, ...call);
      expect(await mine.ok('get', '/employees')).toEqual([]);
      expect(await mine.ok('get', '/leaves')).toEqual([]);
      expect(await mine.ok('get', '/salary/advances')).toEqual([]);
      const { rows } = await mine.ok('get', `/salary?month=${MONTH}`);
      expect(rows).toEqual([]);
    });
  });
});

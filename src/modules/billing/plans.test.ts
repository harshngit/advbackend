import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin, type TestAdmin } from '../../../tests/helpers/admin.js';
import { setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { call, person, PUNE, responder, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { paymentsTick } from '../../jobs/runner.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { ENTITLEMENT_CATALOG, FEATURES, entitlementsSchema } from './catalog.js';

const app = createApp();
beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => setPushProviderForTests(null));

const CLIENT_FREE = {
  consultationRequestsPerMonth: null,
  openRequestsPerMonth: null,
  storageMb: null,
};
const ADV_FREE = {
  storageMb: null,
  activeCasesMax: null,
  jobPostsPerMonth: null,
  proxyRequestsPerMonth: null,
  creditsIncluded: 0,
};

/** resetState empties plans: put the two FREE plans back as the migration makes them. */
async function seedFree() {
  await db
    .insertInto('plans')
    .values([
      {
        name: 'Free',
        price_paise: 0,
        billing_period: 'monthly',
        audience: 'client',
        entitlements: JSON.stringify(CLIENT_FREE),
        is_free: true,
      },
      {
        name: 'Free',
        price_paise: 0,
        billing_period: 'monthly',
        audience: 'advocate',
        entitlements: JSON.stringify(ADV_FREE),
        is_free: true,
      },
    ])
    .execute();
}
beforeEach(async () => {
  await resetState();
  await seedFree();
});

const as = (p: Person) => call(app, p.token);
const asAdmin = (a: TestAdmin) => ({
  get: (path: string) => request(app).get(path).set('authorization', `Bearer ${a.accessToken}`),
  post: (path: string, body: object = {}) =>
    request(app).post(path).set('authorization', `Bearer ${a.accessToken}`).send(body),
  patch: (path: string, body: object) =>
    request(app).patch(path).set('authorization', `Bearer ${a.accessToken}`).send(body),
});
const superAdmin = async () => asAdmin(await signedInAdmin(app, ['super']));
const freeId = async (audience: 'client' | 'advocate') =>
  (
    await db
      .selectFrom('plans')
      .select('id')
      .where('audience', '=', audience)
      .where('is_free', '=', true)
      .executeTakeFirstOrThrow()
  ).id;
const setFree = async (audience: 'client' | 'advocate', e: object) =>
  db
    .updateTable('plans')
    .set({ entitlements: JSON.stringify(e) })
    .where('audience', '=', audience)
    .where('is_free', '=', true)
    .execute();

const planBody = (over: object = {}) => ({
  name: 'Test Plan',
  description: 'More requests',
  pricePaise: 19900,
  billingPeriod: 'monthly',
  audience: 'client',
  entitlements: { consultationRequestsPerMonth: 20 },
  ...over,
});
async function createPlan(admin: Awaited<ReturnType<typeof superAdmin>>, over: object = {}) {
  const r = await admin.post('/v1/admin/plans', planBody(over));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; pricePaise: string };
}
async function createCoupon(admin: Awaited<ReturnType<typeof superAdmin>>, body: object) {
  const r = await admin.post('/v1/admin/coupons', { kind: 'percent', value: 10, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; usedCount: number };
}
const order = (p: Person, body: object, key: string | null = randomUUID()) => {
  const req = request(app).post('/v1/payments/orders').set('authorization', `Bearer ${p.token}`);
  if (key) req.set('Idempotency-Key', key);
  return req.send(body);
};
const ledgerOf = (orderId: string) =>
  db
    .selectFrom('payment_ledger')
    .selectAll()
    .where('order_id', '=', orderId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();

describe('catalog', () => {
  it('never holds SOS or Call 112, and only these features', () => {
    expect(FEATURES).toEqual([
      'consultationRequestsPerMonth',
      'openRequestsPerMonth',
      'storageMb',
      'activeCasesMax',
      'jobPostsPerMonth',
      'proxyRequestsPerMonth',
      'videoPostsPerMonth',
      'linkedCourtCasesMax',
      'courtRefreshesPerMonth',
      'courtOrderDownloadsPerMonth',
      'actSectionLookupsPerMonth',
      'orderAiSummariesPerMonth',
      'firPdfDownloadsPerMonth',
      'courtCaseSearchesPerMonth',
      'creditsIncluded',
    ]);
    for (const f of FEATURES) expect(f.toLowerCase()).not.toMatch(/sos|112|emergency|call/);
    for (const e of Object.values(ENTITLEMENT_CATALOG)) expect(e.label).not.toMatch(/sos|112/i);
  });

  it('a schema per audience: unknown keys refused, credits only 0, null = unlimited', () => {
    expect(entitlementsSchema('client').safeParse({ storageMb: null }).success).toBe(true);
    expect(entitlementsSchema('client').safeParse({ activeCasesMax: 3 }).success).toBe(false);
    expect(entitlementsSchema('advocate').safeParse({ creditsIncluded: 0 }).success).toBe(true);
    expect(entitlementsSchema('advocate').safeParse({ creditsIncluded: 5 }).success).toBe(false);
    expect(entitlementsSchema('advocate').safeParse({ storageMb: -1 }).success).toBe(false);
  });
});

describe('permissions', () => {
  it('admin routes: super only; moderator / verifier 403; app token 401', async () => {
    const c = await person(app, 'client');
    const id = await freeId('client');
    const routes: [string, string, object?][] = [
      ['get', '/v1/admin/plans'],
      ['post', '/v1/admin/plans', planBody()],
      ['patch', `/v1/admin/plans/${id}`, { name: 'X' }],
      ['post', `/v1/admin/plans/${id}/archive`],
      ['post', '/v1/admin/plans/reorder', { ids: [id] }],
      ['get', '/v1/admin/coupons'],
      ['post', '/v1/admin/coupons', { code: 'ABC', kind: 'fixed', value: 100 }],
      ['patch', `/v1/admin/coupons/${randomUUID()}`, { isActive: false }],
    ];
    for (const roles of [['moderator'], ['verifier']] as const) {
      const a = asAdmin(await signedInAdmin(app, [...roles]));
      for (const [m, path, b] of routes) {
        const r =
          m === 'get'
            ? await a.get(path)
            : m === 'patch'
              ? await a.patch(path, b ?? {})
              : await a.post(path, b ?? {});
        expect(r.status, `${roles} ${m} ${path}`).toBe(403);
      }
    }
    for (const [m, path, b] of routes) {
      const r = await (request(app) as never as Record<string, (p: string) => request.Test>)[m]!(
        path,
      )
        .set('authorization', `Bearer ${c.token}`)
        .send(b ?? {});
      expect(r.status, `${m} ${path}`).toBe(401);
    }
    expect((await (await superAdmin()).get('/v1/admin/plans')).status).toBe(200);
  });

  it('app routes need a signed-in user (401)', async () => {
    const id = await freeId('client');
    expect((await request(app).get('/v1/plans')).status).toBe(401);
    expect((await request(app).get('/v1/plans/me')).status).toBe(401);
    expect(
      (await request(app).post(`/v1/plans/${id}/coupon-check`).send({ code: 'X' })).status,
    ).toBe(401);
    expect((await request(app).post('/v1/payments/orders').send({ planId: id })).status).toBe(401);
    expect((await request(app).get(`/v1/payments/orders/${randomUUID()}`)).status).toBe(401);
    const admin = await signedInAdmin(app, ['super']);
    const r = await request(app)
      .get('/v1/plans')
      .set('authorization', `Bearer ${admin.accessToken}`);
    expect(r.status).toBe(401);
  });
});

describe('admin plans', () => {
  it('create / edit / archive / reorder, each audited', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    expect(p).toMatchObject({
      pricePaise: '19900',
      currency: 'INR',
      entitlements: {
        consultationRequestsPerMonth: 20,
        openRequestsPerMonth: null,
        storageMb: null,
      },
      isFree: false,
      isActive: true,
      activeSubscribers: 0,
    });
    const q = await createPlan(admin, { name: 'Yearly', billingPeriod: 'yearly' });
    const edit = await admin.patch(`/v1/admin/plans/${p.id}`, {
      pricePaise: 29900,
      entitlements: { storageMb: 500 },
    });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({
      pricePaise: '29900',
      entitlements: { storageMb: 500, consultationRequestsPerMonth: null },
    });
    const re = await admin.post('/v1/admin/plans/reorder', { ids: [q.id, p.id] });
    expect(re.status).toBe(200);
    expect(re.body.items.map((x: { id: string }) => x.id)).toEqual([q.id, p.id]);
    const arch = await admin.post(`/v1/admin/plans/${p.id}/archive`);
    expect(arch.body).toMatchObject({ isActive: false });
    expect(arch.body.archivedAt).not.toBeNull();
    expect((await admin.patch(`/v1/admin/plans/${p.id}`, { name: 'Y' })).body.error.code).toBe(
      'PLAN_ARCHIVED',
    );
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_type', '=', 'plan')
      .orderBy('created_at')
      .execute();
    expect(audit.map((a) => a.action)).toEqual([
      'plan.create',
      'plan.create',
      'plan.update',
      'plan.reorder',
      'plan.archive',
    ]);
  });

  it('validation: unknown feature, other audience feature, advocate credits > 0 (clear error)', async () => {
    const admin = await superAdmin();
    const bad = await admin.post('/v1/admin/plans', planBody({ entitlements: { sosCalls: 3 } }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('entitlements.sosCalls');
    const other = await admin.post(
      '/v1/admin/plans',
      planBody({ entitlements: { activeCasesMax: 3 } }),
    );
    expect(other.status).toBe(400);
    const credits = await admin.post(
      '/v1/admin/plans',
      planBody({ audience: 'advocate', entitlements: { creditsIncluded: 5 } }),
    );
    expect(credits.status).toBe(400);
    expect(credits.body.error.details.fields[0]).toMatchObject({
      path: 'entitlements.creditsIncluded',
      message: expect.stringContaining('must stay 0'),
    });
    const fields = await admin.post('/v1/admin/plans', { name: '', pricePaise: 0, extra: 1 });
    expect(fields.status).toBe(400);
    const paths = fields.body.error.details.fields.map((f: { path: string }) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['name', 'pricePaise', 'extra', 'audience']));
    // an advocate plan with credits 0 is fine
    await createPlan(admin, { audience: 'advocate', entitlements: { creditsIncluded: 0 } });
  });

  it('the FREE plan is editable but stays free and active; unknown ids → 404', async () => {
    const admin = await superAdmin();
    const id = await freeId('client');
    expect((await admin.post(`/v1/admin/plans/${id}/archive`)).body.error.code).toBe(
      'PLAN_FREE_LOCKED',
    );
    expect((await admin.patch(`/v1/admin/plans/${id}`, { pricePaise: 100 })).status).toBe(400);
    expect((await admin.patch(`/v1/admin/plans/${id}`, { isActive: false })).status).toBe(409);
    const ok = await admin.patch(`/v1/admin/plans/${id}`, {
      entitlements: { consultationRequestsPerMonth: 3 },
    });
    expect(ok.body.entitlements.consultationRequestsPerMonth).toBe(3);
    expect((await admin.patch(`/v1/admin/plans/${randomUUID()}`, { name: 'Z' })).status).toBe(404);
    expect((await admin.post(`/v1/admin/plans/${randomUUID()}/archive`)).status).toBe(404);
  });
});

describe('app plans', () => {
  it('each role sees only its own active plans, FREE first; test accounts too', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    await createPlan(admin, { name: 'Hidden', isActive: false });
    const arch = await createPlan(admin, { name: 'Old' });
    await admin.post(`/v1/admin/plans/${arch.id}/archive`);
    const advPlan = await createPlan(admin, {
      name: 'Adv Pro',
      audience: 'advocate',
      entitlements: { activeCasesMax: 100 },
    });
    const c = await person(app, 'client');
    const names = async (x: Person) =>
      ((await as(x).get('/v1/plans')).body.items as { id: string; name: string }[]).map(
        (i) => i.name,
      );
    expect(await names(c)).toEqual(['Free', 'Test Plan']);
    const a = await person(app, 'advocate');
    expect(await names(a)).toEqual(['Free', 'Adv Pro']);
    await db.updateTable('users').set({ is_test_account: true }).where('id', '=', c.id).execute();
    expect(await names(c)).toEqual(['Free', 'Test Plan']);
    // another role's plan cannot be quoted or bought
    expect(
      (await as(c).post(`/v1/plans/${advPlan.id}/coupon-check`, { code: 'NOPE' })).status,
    ).toBe(404);
    expect((await order(c, { planId: advPlan.id })).status).toBe(404);
    expect(p.id).toBeTruthy();
  });

  it('my plan: FREE with usage, limits from the plan as it is now', async () => {
    const c = await person(app, 'client');
    await setFree('client', { ...CLIENT_FREE, consultationRequestsPerMonth: 2 });
    const me = await as(c).get('/v1/plans/me');
    expect(me.status).toBe(200);
    expect(me.body.subscription).toBeNull();
    expect(me.body.plan).toMatchObject({ name: 'Free', isFree: true });
    expect(me.body.usage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          feature: 'consultationRequestsPerMonth',
          limit: 2,
          used: 0,
          resetsAt: expect.any(String),
        }),
        expect.objectContaining({ feature: 'storageMb', limit: null, resetsAt: null }),
      ]),
    );
  });
});

describe('coupons', () => {
  it('rules: case-insensitive, expired, not started, wrong plan, percent cap, fixed > price', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    const other = await createPlan(admin, { name: 'Other' });
    const day = 86_400_000;
    await createCoupon(admin, { code: 'Save10', kind: 'percent', value: 10 });
    await createCoupon(admin, { code: 'CAP', kind: 'percent', value: 50, maxDiscountPaise: 5000 });
    await createCoupon(admin, { code: 'BIG', kind: 'fixed', value: 50000 });
    await createCoupon(admin, {
      code: 'OLD',
      validFrom: new Date(Date.now() - 3 * day).toISOString(),
      validTo: new Date(Date.now() - day).toISOString(),
    });
    await createCoupon(admin, {
      code: 'SOON',
      validFrom: new Date(Date.now() + day).toISOString(),
    });
    await createCoupon(admin, { code: 'ONLYOTHER', planIds: [other.id] });
    await createCoupon(admin, { code: 'OFF', isActive: false });
    const c = await person(app, 'client');
    const check = (code: string) => as(c).post(`/v1/plans/${p.id}/coupon-check`, { code });
    expect((await check('save10')).body).toEqual({
      planId: p.id,
      couponCode: 'Save10',
      originalPaise: '19900',
      discountPaise: '1990',
      finalPaise: '17910',
      currency: 'INR',
    });
    expect((await check('cap')).body).toMatchObject({ discountPaise: '5000', finalPaise: '14900' });
    expect((await check('BIG')).body).toMatchObject({ discountPaise: '19900', finalPaise: '0' });
    const code = async (x: string) => {
      const r = await check(x);
      expect(r.status).toBe(422);
      return r.body.error.code as string;
    };
    expect(await code('OLD')).toBe('COUPON_EXPIRED');
    expect(await code('SOON')).toBe('COUPON_NOT_STARTED');
    expect(await code('ONLYOTHER')).toBe('COUPON_NOT_FOR_PLAN');
    expect(await code('OFF')).toBe('COUPON_INVALID');
    expect(await code('NOSUCH')).toBe('COUPON_INVALID');
    // FREE plan is not for sale
    const f = await as(c).post(`/v1/plans/${await freeId('client')}/coupon-check`, { code: 'BIG' });
    expect(f.body.error.code).toBe('PLAN_NOT_FOR_SALE');
    // a duplicate code, any case
    expect(
      (await admin.post('/v1/admin/coupons', { code: 'SAVE10', kind: 'fixed', value: 1 })).body
        .error.code,
    ).toBe('COUPON_CODE_TAKEN');
    expect(
      (await admin.post('/v1/admin/coupons', { code: 'PCT', kind: 'percent', value: 150 })).status,
    ).toBe(400);
  });

  it('limits: total and per user, counted only after a successful grant', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    const once = await createCoupon(admin, {
      code: 'FREE1',
      kind: 'percent',
      value: 100,
      perUserLimit: 1,
    });
    const total = await createCoupon(admin, {
      code: 'TOTAL1',
      kind: 'fixed',
      value: 99999,
      totalLimit: 1,
    });
    const [c1, c2] = [await person(app, 'client'), await person(app, 'client')];
    // checks never count
    for (let i = 0; i < 3; i++) {
      expect((await as(c1).post(`/v1/plans/${p.id}/coupon-check`, { code: 'FREE1' })).status).toBe(
        200,
      );
    }
    const list = async () =>
      (await admin.get('/v1/admin/coupons')).body.items as { code: string; usedCount: number }[];
    expect((await list()).find((x) => x.code === 'FREE1')!.usedCount).toBe(0);
    expect((await order(c1, { planId: p.id, couponCode: 'free1' })).status).toBe(201);
    expect((await list()).find((x) => x.code === 'FREE1')!.usedCount).toBe(1);
    const again = await as(c1).post(`/v1/plans/${p.id}/coupon-check`, { code: 'FREE1' });
    expect(again.body.error.code).toBe('COUPON_ALREADY_USED');
    const againOrder = await order(c1, { planId: p.id, couponCode: 'FREE1' });
    expect(againOrder.body.error.code).toBe('COUPON_ALREADY_USED');
    // total limit 1
    expect((await order(c2, { planId: p.id, couponCode: 'TOTAL1' })).status).toBe(201);
    const c3 = await person(app, 'client');
    const used = await as(c3).post(`/v1/plans/${p.id}/coupon-check`, { code: 'TOTAL1' });
    expect(used.body.error.code).toBe('COUPON_USED_UP');
    expect(once.id && total.id).toBeTruthy();
  });
});

describe('orders', () => {
  it('nothing to pay off: PAYMENTS_NOT_ENABLED and no order; Idempotency-Key required', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    const c = await person(app, 'client');
    expect((await order(c, { planId: p.id }, null)).status).toBe(400);
    const r = await order(c, { planId: p.id });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('PAYMENTS_NOT_ENABLED');
    expect(await db.selectFrom('payment_orders').selectAll().execute()).toEqual([]);
    expect((await order(c, { planId: 'x' })).status).toBe(400);
  });

  it('100% coupon: granted without a provider, ledger rows of 0, price snapshot kept', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    await createCoupon(admin, { code: 'TEST100', kind: 'percent', value: 100, planIds: [p.id] });
    const c = await person(app, 'client');
    const r = await order(c, { planId: p.id, couponCode: 'test100' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.checkout).toBeNull();
    expect(r.body.order).toMatchObject({
      status: 'granted',
      pricePaise: '19900',
      discountPaise: '19900',
      amountPaise: '0',
      couponCode: 'TEST100',
      provider: 'none',
      planName: 'Test Plan',
    });
    const rows = await ledgerOf(r.body.order.id);
    expect(rows.map((x) => [x.kind, x.amount_paise])).toEqual([
      ['order_created', '0'],
      ['granted', '0'],
    ]);
    // the admin changes the price: the buyer's record does not move
    await admin.patch(`/v1/admin/plans/${p.id}`, { pricePaise: 99900 });
    const me = await as(c).get('/v1/plans/me');
    expect(me.body.plan).toMatchObject({ id: p.id, pricePaise: '99900' });
    expect(me.body.subscription).toMatchObject({ pricePaise: '19900', paidPaise: '0' });
    expect(Date.parse(me.body.subscription.validUntil)).toBeGreaterThan(
      Date.now() + 27 * 86_400_000,
    );
    expect((await as(c).get(`/v1/payments/orders/${r.body.order.id}`)).body.pricePaise).toBe(
      '19900',
    );
    // one plan at a time
    await createCoupon(admin, { code: 'MORE', kind: 'percent', value: 100 });
    expect((await order(c, { planId: p.id, couponCode: 'MORE' })).body.error.code).toBe(
      'SUBSCRIPTION_ACTIVE',
    );
    // another user's order → 404
    const other = await person(app, 'client');
    expect((await as(other).get(`/v1/payments/orders/${r.body.order.id}`)).status).toBe(404);
    // admin list shows a subscriber
    const plans = (await admin.get('/v1/admin/plans')).body.items as {
      id: string;
      activeSubscribers: number;
    }[];
    expect(plans.find((x) => x.id === p.id)!.activeSubscribers).toBe(1);
  });

  it('the same Idempotency-Key replays the first answer', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    await createCoupon(admin, { code: 'ALL', kind: 'percent', value: 100 });
    const c = await person(app, 'client');
    const key = randomUUID();
    const [a, b] = [
      await order(c, { planId: p.id, couponCode: 'ALL' }, key),
      await order(c, { planId: p.id, couponCode: 'ALL' }, key),
    ];
    expect(b.status).toBe(a.status);
    expect(b.body.order.id).toBe(a.body.order.id);
    expect(await db.selectFrom('payment_orders').select('id').execute()).toHaveLength(1);
  });
});

describe('entitlements are enforced at the action', () => {
  const limited = (feature: string) => (r: request.Response) => {
    expect(r.status, JSON.stringify(r.body)).toBe(402);
    expect(r.body.error).toMatchObject({
      code: 'PLAN_LIMIT_REACHED',
      details: { feature, limit: expect.any(Number), used: expect.any(Number) },
    });
    expect(r.body.error.details.upgrade).toEqual({ plansPath: '/v1/plans' });
  };

  it('client: consultation requests, open requests, storage', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, PUNE);
    const ask = () =>
      as(c).post('/v1/consultations', {
        advocateId: a.id,
        matterType: 'property',
        description: 'Boundary dispute with my neighbour about the wall.',
        preferredMode: 'call',
      });
    await setFree('client', { ...CLIENT_FREE, consultationRequestsPerMonth: 1 });
    expect((await ask()).status).toBe(201);
    await as(c).post(
      `/v1/consultations/${(await db.selectFrom('consultation_requests').select('id').executeTakeFirstOrThrow()).id}/withdraw`,
      {},
    );
    const r = await ask();
    limited('consultationRequestsPerMonth')(r);
    expect(r.body.error.details).toMatchObject({ limit: 1, used: 1 });
    expect(Date.parse(r.body.error.details.resetsAt)).toBeGreaterThan(Date.now());
    // a change to the plan applies at once
    await setFree('client', { ...CLIENT_FREE, consultationRequestsPerMonth: null });
    expect((await ask()).status).toBe(201);

    await setFree('client', { ...CLIENT_FREE, openRequestsPerMonth: 0 });
    limited('openRequestsPerMonth')(
      await as(c).post('/v1/open-requests', {
        matterType: 'family',
        description: 'Need help with a custody matter for my two children.',
        areaText: 'Kothrud, Pune',
        urgency: 'this_week',
        preferredMode: 'in_person',
        lat: PUNE.lat,
        lng: PUNE.lng,
      }),
    );
    await setFree('client', { ...CLIENT_FREE, storageMb: 0 });
    limited('storageMb')(
      await as(c).post('/v1/files/uploads', {
        purpose: 'chat',
        mime: 'application/pdf',
        sizeBytes: 10,
        sha256: 'a'.repeat(64),
      }),
    );
  });

  it('advocate: active cases, job posts, proxy requests', async () => {
    const a = await person(app, 'advocate');
    await setAdvocateStatus(a.id, 'verified');
    await setFree('advocate', { ...ADV_FREE, activeCasesMax: 1 });
    expect((await as(a).post('/v1/cases', { title: 'A v. B', type: 'civil' })).status).toBe(201);
    limited('activeCasesMax')(await as(a).post('/v1/cases', { title: 'C v. D', type: 'civil' }));

    await setFree('advocate', { ...ADV_FREE, jobPostsPerMonth: 0 });
    limited('jobPostsPerMonth')(
      await as(a).post('/v1/jobs', {
        title: 'Junior associate, civil side',
        orgName: 'Deshpande & Co',
        kind: 'associate',
        description: 'Drafting, filing and appearing for dates in the civil courts.',
        practiceAreas: ['civil'],
        payText: '₹15,000 a month',
        city: 'Pune',
        workMode: 'on_site',
      }),
    );
    await setFree('advocate', { ...ADV_FREE, proxyRequestsPerMonth: 0 });
    const courtId = await insertCourt({ name: 'District Court Pune Plans', district: 'Pune' });
    limited('proxyRequestsPerMonth')(
      await as(a).post('/v1/proxy-requests', {
        courtId,
        neededAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
        kind: 'appearance',
        matter: 'Bail application',
      }),
    );
  });

  it('a paid plan replaces the FREE limits', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin, {
      audience: 'advocate',
      entitlements: { activeCasesMax: 5 },
    });
    await createCoupon(admin, { code: 'ADV100', kind: 'percent', value: 100 });
    const a = await person(app, 'advocate');
    await setAdvocateStatus(a.id, 'verified');
    await setFree('advocate', { ...ADV_FREE, activeCasesMax: 0 });
    limited('activeCasesMax')(await as(a).post('/v1/cases', { title: 'A v. B', type: 'civil' }));
    expect((await order(a, { planId: p.id, couponCode: 'ADV100' })).status).toBe(201);
    expect((await as(a).post('/v1/cases', { title: 'A v. B', type: 'civil' })).status).toBe(201);
  });

  it('SOS works with every limit at zero', async () => {
    await setFree('client', {
      consultationRequestsPerMonth: 0,
      openRequestsPerMonth: 0,
      storageMb: 0,
    });
    await setFree('advocate', {
      storageMb: 0,
      activeCasesMax: 0,
      jobPostsPerMonth: 0,
      proxyRequestsPerMonth: 0,
      creditsIncluded: 0,
    });
    const c = await person(app, 'client');
    const a = await responder(app, PUNE);
    const raised = await as(c).post('/v1/sos', {
      category: 'A',
      location: { lat: PUNE.lat, lng: PUNE.lng, accuracyM: 15 },
    });
    expect(raised.status, JSON.stringify(raised.body)).toBe(201);
    const id = raised.body.incident.id as string;
    expect((await as(c).post(`/v1/sos/${id}/send-now`)).status).toBe(200);
    expect((await as(a).post(`/v1/sos/${id}/accept`)).status).toBe(200);
  });
});

describe('jobs and ledger', () => {
  it('expiry: ended plans fall back to FREE; unpaid orders expire after 30 min', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    await createCoupon(admin, { code: 'ALL', kind: 'percent', value: 100 });
    const c = await person(app, 'client');
    await order(c, { planId: p.id, couponCode: 'ALL' });
    await db
      .updateTable('plan_subscriptions')
      .set({ ends_at: sql<Date>`now() - interval '1 minute'` })
      .execute();
    // a pending order (as a real provider would leave it), 31 minutes old
    const o = await db
      .insertInto('payment_orders')
      .values({
        user_id: c.id,
        plan_id: p.id,
        price_paise: 19900,
        amount_paise: 19900,
        plan_snapshot: JSON.stringify({ name: 'Test Plan', billingPeriod: 'monthly' }),
        provider: 'razorpay',
        expires_at: sql<Date>`now() - interval '1 minute'`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await paymentsTick();
    expect((await as(c).get('/v1/plans/me')).body.subscription).toBeNull();
    const sub = await db
      .selectFrom('plan_subscriptions')
      .select('status')
      .executeTakeFirstOrThrow();
    expect(sub.status).toBe('expired');
    const row = await db
      .selectFrom('payment_orders')
      .select('status')
      .where('id', '=', o.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('expired');
    expect((await ledgerOf(o.id)).map((x) => x.kind)).toEqual(['expired']);
    const run = await db
      .selectFrom('job_runs')
      .selectAll()
      .where('name', '=', 'payments.expire')
      .executeTakeFirst();
    expect(run).toBeTruthy();
  });

  it('ledger rows are never changed or deleted', async () => {
    const admin = await superAdmin();
    const p = await createPlan(admin);
    await createCoupon(admin, { code: 'ALL', kind: 'percent', value: 100 });
    const c = await person(app, 'client');
    const r = await order(c, { planId: p.id, couponCode: 'ALL' });
    const [first] = await ledgerOf(r.body.order.id);
    await expect(
      db
        .updateTable('payment_ledger')
        .set({ amount_paise: '5' })
        .where('id', '=', first!.id)
        .execute(),
    ).rejects.toThrow(/never changed/);
    await expect(
      db.deleteFrom('payment_ledger').where('id', '=', first!.id).execute(),
    ).rejects.toThrow(/never changed/);
    await expect(sql`truncate payment_ledger`.execute(db)).rejects.toThrow(/never changed/);
  });
});

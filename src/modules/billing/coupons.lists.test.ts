import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin, type TestAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';

/** Coupon assignment + super-admin coupon and redemption lists (plans/22-coupon-lists.md). */
const app = createApp();
beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => setPushProviderForTests(null));

async function seedFree() {
  await db
    .insertInto('plans')
    .values(
      (['client', 'advocate'] as const).map((audience) => ({
        name: 'Free',
        price_paise: 0,
        billing_period: 'monthly',
        audience,
        entitlements: JSON.stringify({ storageMb: null }),
        is_free: true,
      })),
    )
    .execute();
}
beforeEach(async () => {
  await resetState();
  await seedFree();
});

const asAdmin = (a: TestAdmin) => ({
  get: (path: string) => request(app).get(path).set('authorization', `Bearer ${a.accessToken}`),
  post: (path: string, body: object = {}) =>
    request(app).post(path).set('authorization', `Bearer ${a.accessToken}`).send(body),
  patch: (path: string, body: object) =>
    request(app).patch(path).set('authorization', `Bearer ${a.accessToken}`).send(body),
});
type Admin = ReturnType<typeof asAdmin>;
let boss: TestAdmin;
let sup: Admin;
beforeEach(async () => {
  boss = await signedInAdmin(app, ['super']);
  sup = asAdmin(boss);
});

async function plan(audience: 'client' | 'advocate' = 'client', pricePaise = 19900) {
  const r = await sup.post('/v1/admin/plans', {
    name: `Plan ${audience}`,
    pricePaise,
    billingPeriod: 'monthly',
    audience,
    entitlements: {},
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}
async function coupon(body: object) {
  const r = await sup.post('/v1/admin/coupons', { kind: 'percent', value: 100, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; code: string };
}
const use = async (p: Person, planId: string, code: string) => {
  const r = await request(app)
    .post('/v1/payments/orders')
    .set('authorization', `Bearer ${p.token}`)
    .set('Idempotency-Key', randomUUID())
    .send({ planId, couponCode: code });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { order: { id: string } } & Record<string, unknown>;
};
const audits = (action: string) =>
  db.selectFrom('audit_logs').select(['actor_id', 'meta']).where('action', '=', action).execute();

describe('coupon assignment', () => {
  it('assign on create, change, clear (advocate only; client / admin / unknown → 422), audited', async () => {
    const a1 = await person(app, 'advocate', 'Adv One');
    const a2 = await person(app, 'advocate', 'Adv Two');
    const c = await person(app, 'client');
    await db
      .updateTable('advocate_profiles')
      .set({ enrolment_no: 'MAH/1234/2015' })
      .where('user_id', '=', a1.id)
      .execute();
    const made = await sup.post('/v1/admin/coupons', {
      code: 'GIVE1',
      kind: 'percent',
      value: 10,
      assignedToUserId: a1.id,
    });
    expect(made.status).toBe(201);
    expect(made.body.assignedTo).toEqual({
      id: a1.id,
      name: 'Adv One',
      enrolmentNo: 'MAH/1234/2015',
    });

    for (const bad of [c.id, boss.id, randomUUID()]) {
      const r = await sup.patch(`/v1/admin/coupons/${made.body.id}`, { assignedToUserId: bad });
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('COUPON_ASSIGNEE_NOT_ADVOCATE');
    }
    const badCreate = await sup.post('/v1/admin/coupons', {
      code: 'GIVE2',
      kind: 'fixed',
      value: 100,
      assignedToUserId: c.id,
    });
    expect(badCreate.body.error.code).toBe('COUPON_ASSIGNEE_NOT_ADVOCATE');

    const changed = await sup.patch(`/v1/admin/coupons/${made.body.id}`, {
      assignedToUserId: a2.id,
    });
    expect(changed.body.assignedTo).toMatchObject({
      id: a2.id,
      name: 'Adv Two',
      enrolmentNo: null,
    });
    const cleared = await sup.patch(`/v1/admin/coupons/${made.body.id}`, {
      assignedToUserId: null,
    });
    expect(cleared.body.assignedTo).toBeNull();

    expect((await audits('coupon.create'))[0]!.meta).toMatchObject({ assignedToUserId: a1.id });
    const upd = (await audits('coupon.update')).map((x) => x.meta as Record<string, unknown>);
    expect(upd).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assignedToUserId: { from: a1.id, to: a2.id } }),
        expect.objectContaining({ assignedToUserId: { from: a2.id, to: null } }),
      ]),
    );
    const unassigned = await coupon({ code: 'PLAIN' });
    expect(
      (await sup.get('/v1/admin/coupons')).body.items.find(
        (x: { id: string }) => x.id === unassigned.id,
      ).assignedTo,
    ).toBeNull();
  });
});

describe('List 1: coupons', () => {
  it('fields, usedCount / remaining / discount / lastUsedAt, filters, sort, paging, audited', async () => {
    const a1 = await person(app, 'advocate', 'Adv One');
    const p = await plan();
    const given = await coupon({
      code: 'TESTA100',
      totalLimit: 5,
      perUserLimit: 1,
      assignedToUserId: a1.id,
      planIds: [p.id],
    });
    await coupon({ code: 'OTHER', kind: 'fixed', value: 500, isActive: false });
    await coupon({ code: 'UNLIM' });
    const [c1, c2] = [await person(app, 'client'), await person(app, 'client')];
    await use(c1, p.id, 'TESTA100');
    await use(c2, p.id, 'testa100');

    const all = await sup.get('/v1/admin/coupons');
    expect(all.status).toBe(200);
    const t = all.body.items.find((x: { code: string }) => x.code === 'TESTA100');
    expect(t).toMatchObject({
      kind: 'percent',
      value: 100,
      maxDiscountPaise: null,
      totalLimit: 5,
      perUserLimit: 1,
      planIds: [p.id],
      isActive: true,
      assignedTo: { id: a1.id, name: 'Adv One' },
      usedCount: 2,
      remainingUses: 3,
      totalDiscountGivenPaise: '39800',
      lastUsedAt: expect.any(String),
    });
    expect(all.body.items.find((x: { code: string }) => x.code === 'UNLIM')).toMatchObject({
      usedCount: 0,
      remainingUses: null,
      totalDiscountGivenPaise: '0',
      lastUsedAt: null,
    });

    const codes = async (qs: string) =>
      ((await sup.get(`/v1/admin/coupons${qs}`)).body.items as { code: string }[]).map(
        (x) => x.code,
      );
    expect(await codes(`?assignedTo=${a1.id}`)).toEqual(['TESTA100']);
    expect(await codes('?assigned=true')).toEqual(['TESTA100']);
    expect((await codes('?assigned=false')).sort()).toEqual(['OTHER', 'UNLIM']);
    expect(await codes('?active=false')).toEqual(['OTHER']);
    expect(await codes('?q=a10')).toEqual(['TESTA100']);
    expect((await codes('?sort=most_used'))[0]).toBe('TESTA100');
    expect(await codes('')).toEqual(['UNLIM', 'OTHER', 'TESTA100']); // newest first

    const p1 = await sup.get('/v1/admin/coupons?limit=2');
    expect(p1.body.items).toHaveLength(2);
    const p2 = await sup.get(`/v1/admin/coupons?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((x: { code: string }) => x.code)).toEqual(['TESTA100']);
    expect(p2.body.nextCursor).toBeNull();
    const m1 = await sup.get('/v1/admin/coupons?sort=most_used&limit=1');
    const m2 = await sup.get(
      `/v1/admin/coupons?sort=most_used&limit=5&cursor=${m1.body.nextCursor}`,
    );
    expect(
      [m1.body.items[0].code, ...m2.body.items.map((x: { code: string }) => x.code)].sort(),
    ).toEqual(['OTHER', 'TESTA100', 'UNLIM']);
    expect((await sup.get('/v1/admin/coupons?sort=bad')).status).toBe(400);
    expect((await sup.get('/v1/admin/coupons?cursor=zzz')).status).toBe(400);

    const a = await audits('coupon.list');
    expect(a.length).toBeGreaterThan(5);
    expect(
      a.find(
        (x) => (x.meta as { filters: object }).filters && JSON.stringify(x.meta).includes(a1.id),
      ),
    ).toMatchObject({ actor_id: boss.id });
    expect(given.id).toBeTruthy();
  });
});

describe('List 2: redemptions', () => {
  it('per coupon and per advocate (+ summary), masking, refunded status, paging, audited; 404', async () => {
    const a1 = await person(app, 'advocate', 'Adv One');
    const a2 = await person(app, 'advocate', 'Adv Two');
    const pc = await plan('client', 19900);
    const pa = await plan('advocate', 49900);
    const t1 = await coupon({
      code: 'TESTA100',
      totalLimit: 5,
      perUserLimit: 1,
      assignedToUserId: a1.id,
    });
    await coupon({ code: 'HALF', value: 50, assignedToUserId: a1.id });
    const other = await coupon({ code: 'NOTA1', assignedToUserId: a2.id });
    const c1 = await person(app, 'client', 'Client One');
    const c2 = await person(app, 'client', 'Client Two');
    const adv = await person(app, 'advocate', 'Adv Buyer');
    const o1 = await use(c1, pc.id, 'TESTA100');
    await use(c2, pc.id, 'TESTA100');
    await use(adv, pa.id, 'TESTA100');
    await use(await person(app, 'client', 'Client Three'), pc.id, 'NOTA1');
    // HALF (50%) is given to a1 but never used: it counts in couponsGiven only
    // a refunded order is still listed, with its status
    await db
      .updateTable('payment_orders')
      .set({ status: 'refunded' })
      .where('id', '=', o1.order.id)
      .execute();

    const per = await sup.get(`/v1/admin/coupons/${t1.id}/redemptions`);
    expect(per.status).toBe(200);
    expect(per.body.items).toHaveLength(3);
    expect(per.body).not.toHaveProperty('summary');
    const r1 = per.body.items.find((x: { user: { id: string } }) => x.user.id === c1.id);
    expect(r1).toMatchObject({
      couponCode: 'TESTA100',
      user: { name: 'Client One', role: 'client' },
      plan: { id: pc.id, name: 'Plan client' },
      orderId: o1.order.id,
      originalPaise: '19900',
      discountPaise: '19900',
      finalPaise: '0',
      paymentStatus: 'refunded',
    });
    expect(r1.user.phone).toMatch(/^\*{6}\d{4}$/);
    expect(r1.user.phone.slice(-4)).toBe(c1.phone.slice(-4));
    expect(r1.user.email).toMatch(/^.\*\*\*@/);
    expect(JSON.stringify(per.body)).not.toContain(c1.phone);
    expect(
      per.body.items.find((x: { user: { id: string } }) => x.user.id === adv.id),
    ).toMatchObject({
      user: { role: 'advocate' },
      paymentStatus: 'granted',
      originalPaise: '49900',
    });

    const byAdv = await sup.get(`/v1/admin/coupon-redemptions?assignedTo=${a1.id}`);
    expect(byAdv.body.items).toHaveLength(3); // HALF unused; NOTA1 belongs to a2
    expect(byAdv.body.summary).toEqual({
      couponsGiven: 2,
      totalRedemptions: 3,
      uniqueUsers: 3,
      totalDiscountGivenPaise: String(19900 + 19900 + 49900),
    });
    const a2s = await sup.get(`/v1/admin/coupon-redemptions?assignedTo=${a2.id}`);
    expect(a2s.body.summary).toMatchObject({
      couponsGiven: 1,
      totalRedemptions: 1,
      uniqueUsers: 1,
    });
    expect(
      (await sup.get(`/v1/admin/coupon-redemptions?couponId=${other.id}`)).body.items,
    ).toHaveLength(1);
    const none = await sup.get(
      `/v1/admin/coupon-redemptions?assignedTo=${a1.id}&from=2020-01-01T00:00:00Z&to=2020-02-01T00:00:00Z`,
    );
    expect(none.body.items).toEqual([]);
    expect(none.body.summary).toMatchObject({
      couponsGiven: 2,
      totalRedemptions: 0,
      uniqueUsers: 0,
    });

    const pg1 = await sup.get(`/v1/admin/coupons/${t1.id}/redemptions?limit=2`);
    const pg2 = await sup.get(
      `/v1/admin/coupons/${t1.id}/redemptions?limit=2&cursor=${pg1.body.nextCursor}`,
    );
    expect([...pg1.body.items, ...pg2.body.items].map((x: { id: string }) => x.id)).toEqual(
      per.body.items.map((x: { id: string }) => x.id),
    );
    expect(pg2.body.nextCursor).toBeNull();
    // newest first
    const times = per.body.items.map((x: { usedAt: string }) => Date.parse(x.usedAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    expect((await sup.get(`/v1/admin/coupons/${randomUUID()}/redemptions`)).status).toBe(404);
    expect((await sup.get(`/v1/admin/coupon-redemptions?couponId=${randomUUID()}`)).status).toBe(
      404,
    );
    expect((await sup.get('/v1/admin/coupon-redemptions?assignedTo=x')).status).toBe(400);
    expect((await audits('coupon.redemptions.list')).length).toBeGreaterThanOrEqual(6);
  });
});

describe('access', () => {
  it('moderator / verifier → 403; app token / none → 401', async () => {
    const c = await person(app, 'client');
    for (const roles of [['moderator'], ['verifier']] as const) {
      const a = asAdmin(await signedInAdmin(app, [...roles]));
      for (const path of [
        '/v1/admin/coupons',
        `/v1/admin/coupons/${randomUUID()}/redemptions`,
        '/v1/admin/coupon-redemptions',
      ]) {
        expect((await a.get(path)).status).toBe(403);
      }
    }
    for (const path of ['/v1/admin/coupons', '/v1/admin/coupon-redemptions']) {
      expect((await request(app).get(path)).status).toBe(401);
      expect((await request(app).get(path).set('authorization', `Bearer ${c.token}`)).status).toBe(
        401,
      );
    }
  });
});

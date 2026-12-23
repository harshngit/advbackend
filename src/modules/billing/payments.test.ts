import { createHmac, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedInAdmin, type TestAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import {
  type PaymentProvider,
  paymentProvider,
  setPaymentProviderForTests,
} from '../../lib/providers/payments.js';
import {
  createRazorpayProvider,
  paymentSignatureOk,
  webhookSignatureOk,
} from '../../lib/providers/payments-razorpay.js';

/** Razorpay is MOCKED here: no network call is ever made. */
const app = createApp();
const KEY_SECRET = 'test_key_secret';
const WEBHOOK_SECRET = 'test_webhook_secret';

let calls: { createOrder: unknown[]; refund: unknown[] };
let orderSeq = 0;
function fakeRazorpay(): PaymentProvider {
  return {
    name: 'razorpay',
    available: true,
    keyId: 'rzp_test_KEYID',
    createOrder: async (o) => {
      calls.createOrder.push(o);
      return { id: `order_TEST${++orderSeq}` };
    },
    refund: async (paymentId, amountPaise, notes) => {
      calls.refund.push({ paymentId, amountPaise, notes });
      return { id: `rfnd_TEST${calls.refund.length}` };
    },
    verifyPayment: (o, p, s) => paymentSignatureOk(KEY_SECRET, o, p, s),
    verifyWebhook: (raw, s) => webhookSignatureOk(WEBHOOK_SECRET, raw, s),
  };
}

beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => {
  setPushProviderForTests(null);
  setPaymentProviderForTests(null);
});
beforeEach(async () => {
  await resetState();
  calls = { createOrder: [], refund: [] };
  setPaymentProviderForTests(fakeRazorpay());
});
afterEach(() => vi.restoreAllMocks());

const as = (p: Person) => call(app, p.token);
const asAdmin = (a: TestAdmin) => ({
  get: (path: string) => request(app).get(path).set('authorization', `Bearer ${a.accessToken}`),
  post: (path: string, body: object = {}) =>
    request(app).post(path).set('authorization', `Bearer ${a.accessToken}`).send(body),
});
const sign = (orderId: string, paymentId: string, secret = KEY_SECRET) =>
  createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

async function setup() {
  const admin = asAdmin(await signedInAdmin(app, ['super']));
  const plan = await admin.post('/v1/admin/plans', {
    name: 'Test Plan',
    pricePaise: 19900,
    billingPeriod: 'monthly',
    audience: 'client',
    entitlements: { consultationRequestsPerMonth: 50 },
  });
  expect(plan.status).toBe(201);
  const c = await person(app, 'client');
  return { admin, planId: plan.body.id as string, c };
}
async function startOrder(c: Person, body: object) {
  const r = await request(app)
    .post('/v1/payments/orders')
    .set('authorization', `Bearer ${c.token}`)
    .set('Idempotency-Key', randomUUID())
    .send(body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as {
    order: { id: string; status: string; amountPaise: string };
    checkout: { orderId: string; keyId: string; amountPaise: string };
  };
}
const verify = (c: Person, id: string, body: object) =>
  as(c).post(`/v1/payments/orders/${id}/verify`, body);
const goodVerify = (rzpOrder: string, paymentId = 'pay_TESTOK123456') => ({
  razorpayOrderId: rzpOrder,
  razorpayPaymentId: paymentId,
  razorpaySignature: sign(rzpOrder, paymentId),
});
function webhook(evt: object, opts: { id?: string; secret?: string | null } = {}) {
  const raw = JSON.stringify(evt);
  const req = request(app)
    .post('/v1/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set('x-razorpay-event-id', opts.id ?? `evt_${randomUUID()}`);
  if (opts.secret !== null) {
    req.set(
      'x-razorpay-signature',
      createHmac('sha256', opts.secret ?? WEBHOOK_SECRET)
        .update(raw)
        .digest('hex'),
    );
  }
  return req.send(raw);
}
const captured = (orderId: string, paymentId: string, amount = 19900) => ({
  event: 'payment.captured',
  payload: {
    payment: { entity: { id: paymentId, order_id: orderId, amount, status: 'captured' } },
  },
});
const ledgerKinds = async (orderId: string) =>
  (
    await db
      .selectFrom('payment_ledger')
      .select(['kind', 'amount_paise'])
      .where('order_id', '=', orderId)
      .orderBy('created_at')
      .orderBy('id')
      .execute()
  ).map((r) => `${r.kind}:${r.amount_paise}`);
const count = async (table: 'plan_subscriptions' | 'coupon_redemptions') =>
  (await db.selectFrom(table).select('id').execute()).length;

describe('create order with Razorpay', () => {
  it('server sets the amount; checkout data; coupon not counted before payment', async () => {
    const { admin, planId, c } = await setup();
    await admin.post('/v1/admin/coupons', { code: 'TEN', kind: 'percent', value: 10 });
    const out = await startOrder(c, { planId, couponCode: 'ten' });
    expect(out.order).toMatchObject({
      status: 'created',
      amountPaise: '17910',
      provider: 'razorpay',
    });
    expect(out.checkout).toEqual({
      provider: 'razorpay',
      keyId: 'rzp_test_KEYID',
      orderId: 'order_TEST' + orderSeq,
      amountPaise: '17910',
      currency: 'INR',
      name: 'Advo360',
      description: 'Test Plan',
    });
    expect(calls.createOrder).toEqual([
      { amountPaise: 17910n, receipt: out.order.id, notes: { orderId: out.order.id } },
    ]);
    expect(await ledgerKinds(out.order.id)).toEqual(['order_created:17910']);
    expect(await count('coupon_redemptions')).toBe(0);
  });
});

describe('verify', () => {
  it('good signature grants once; repeat is a no-op', async () => {
    const { planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    const r = await verify(c, order.id, goodVerify(checkout.orderId));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'granted' });
    expect((await verify(c, order.id, goodVerify(checkout.orderId))).body.status).toBe('granted');
    expect(await ledgerKinds(order.id)).toEqual([
      'order_created:19900',
      'payment_captured:19900',
      'granted:19900',
    ]);
    expect(await count('plan_subscriptions')).toBe(1);
    expect((await as(c).get('/v1/plans/me')).body.subscription).toMatchObject({
      paidPaise: '19900',
    });
  });

  it('bad signature, wrong order id, another user, validation, not signed in', async () => {
    const { planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    const bad = await verify(c, order.id, {
      ...goodVerify(checkout.orderId),
      razorpaySignature: sign(checkout.orderId, 'pay_TESTOK123456', 'wrong'),
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('PAYMENT_SIGNATURE_INVALID');
    const wrongOrder = await verify(c, order.id, goodVerify('order_OTHER'));
    expect(wrongOrder.body.error.code).toBe('PAYMENT_SIGNATURE_INVALID');
    const other = await person(app, 'client');
    expect((await verify(other, order.id, goodVerify(checkout.orderId))).status).toBe(404);
    const v = await verify(c, order.id, { razorpayOrderId: '', razorpaySignature: 'zz' });
    expect(v.status).toBe(400);
    expect(
      (await request(app).post(`/v1/payments/orders/${order.id}/verify`).send({})).status,
    ).toBe(401);
    expect((await as(c).get(`/v1/payments/orders/${order.id}`)).body.status).toBe('created');
    expect(await count('plan_subscriptions')).toBe(0);
  });

  it('never logs the signature or the full payment id', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    const sig = sign(checkout.orderId, 'pay_SECRETPAYMENT99', 'wrong');
    await verify(c, order.id, {
      razorpayOrderId: checkout.orderId,
      razorpayPaymentId: 'pay_SECRETPAYMENT99',
      razorpaySignature: sig,
    });
    const logged = JSON.stringify(
      warn.mock.calls.filter((c) => typeof c[1] === 'string' && c[1].includes('signature')),
    );
    expect(logged).toContain('pay_…NT99');
    expect(logged).not.toContain('pay_SECRETPAYMENT99');
    expect(logged).not.toContain(sig);
  });
});

describe('webhook', () => {
  it('unsigned or bad signature → 401, nothing changes', async () => {
    const { planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    const evt = captured(checkout.orderId, 'pay_WH1');
    expect((await webhook(evt, { secret: null })).status).toBe(401);
    const bad = await webhook(evt, { secret: 'nope' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect((await as(c).get(`/v1/payments/orders/${order.id}`)).body.status).toBe('created');
  });

  it('captured grants; a duplicate event id changes nothing', async () => {
    const { planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    const evt = captured(checkout.orderId, 'pay_WH2');
    const r = await webhook(evt, { id: 'evt_SAME' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, duplicate: false });
    const again = await webhook(evt, { id: 'evt_SAME' });
    expect(again.body).toEqual({ ok: true, duplicate: true });
    expect(await ledgerKinds(order.id)).toEqual([
      'order_created:19900',
      'payment_captured:19900',
      'granted:19900',
    ]);
  });

  it('verify + webhook race: granted exactly once', async () => {
    const { admin, planId, c } = await setup();
    await admin.post('/v1/admin/coupons', { code: 'TEN', kind: 'percent', value: 10 });
    const { order, checkout } = await startOrder(c, { planId, couponCode: 'TEN' });
    await Promise.all([
      verify(c, order.id, goodVerify(checkout.orderId, 'pay_RACE1')),
      webhook(captured(checkout.orderId, 'pay_RACE1', 17910)),
      webhook(captured(checkout.orderId, 'pay_RACE1', 17910)),
    ]);
    expect(await ledgerKinds(order.id)).toEqual([
      'order_created:17910',
      'payment_captured:17910',
      'granted:17910',
    ]);
    expect(await count('plan_subscriptions')).toBe(1);
    expect(await count('coupon_redemptions')).toBe(1);
  });

  it('failed payment: order failed + ledger row; a later capture still grants', async () => {
    const { planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    const failed = {
      event: 'payment.failed',
      payload: { payment: { entity: { id: 'pay_F1', order_id: checkout.orderId, amount: 19900 } } },
    };
    expect((await webhook(failed)).status).toBe(200);
    expect((await as(c).get(`/v1/payments/orders/${order.id}`)).body.status).toBe('failed');
    await webhook(captured(checkout.orderId, 'pay_OK2'));
    expect((await as(c).get(`/v1/payments/orders/${order.id}`)).body.status).toBe('granted');
    expect(await ledgerKinds(order.id)).toEqual([
      'order_created:19900',
      'payment_failed:19900',
      'payment_captured:19900',
      'granted:19900',
    ]);
  });

  it('a wrong amount is recorded but never grants; an expired order still grants when paid', async () => {
    const { planId, c } = await setup();
    const a = await startOrder(c, { planId });
    await webhook(captured(a.checkout.orderId, 'pay_LOW', 100));
    expect((await as(c).get(`/v1/payments/orders/${a.order.id}`)).body.status).toBe('paid');
    expect(await count('plan_subscriptions')).toBe(0);

    const c2 = await person(app, 'client');
    const b = await startOrder(c2, { planId });
    await db
      .updateTable('payment_orders')
      .set({ status: 'expired' })
      .where('id', '=', b.order.id)
      .execute();
    await webhook(captured(b.checkout.orderId, 'pay_LATE'));
    expect((await as(c2).get(`/v1/payments/orders/${b.order.id}`)).body.status).toBe('granted');
  });
});

describe('admin payments', () => {
  it('refund: through Razorpay, access ends, audited; webhook afterwards changes nothing', async () => {
    const { admin, planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    await verify(c, order.id, goodVerify(checkout.orderId, 'pay_REF1'));
    const r = await admin.post(`/v1/admin/payments/${order.id}/refund`, {
      reason: 'Asked by user',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'refunded' });
    expect(calls.refund).toEqual([
      { paymentId: 'pay_REF1', amountPaise: 19900n, notes: { orderId: order.id } },
    ]);
    expect((await as(c).get('/v1/plans/me')).body.subscription).toBeNull();
    const refundEvt = {
      event: 'refund.processed',
      payload: { refund: { entity: { id: 'rfnd_TEST1', payment_id: 'pay_REF1', amount: 19900 } } },
    };
    expect((await webhook(refundEvt)).status).toBe(200);
    expect(await ledgerKinds(order.id)).toEqual([
      'order_created:19900',
      'payment_captured:19900',
      'granted:19900',
      'refunded:19900',
    ]);
    const again = await admin.post(`/v1/admin/payments/${order.id}/refund`, { reason: 'Again' });
    expect(again.body.error.code).toBe('ORDER_NOT_REFUNDABLE');
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('action', '=', 'payment.refund')
      .execute();
    expect(audit).toHaveLength(1);
  });

  it('refund from the Razorpay dashboard (webhook) also ends access', async () => {
    const { planId, c } = await setup();
    const { order, checkout } = await startOrder(c, { planId });
    await verify(c, order.id, goodVerify(checkout.orderId, 'pay_DASH'));
    await webhook({
      event: 'refund.processed',
      payload: { refund: { entity: { id: 'rfnd_DASH', payment_id: 'pay_DASH', amount: 19900 } } },
    });
    expect((await as(c).get(`/v1/payments/orders/${order.id}`)).body.status).toBe('refunded');
    expect((await as(c).get('/v1/plans/me')).body.subscription).toBeNull();
  });

  it('list (filters, cursor) and view (with ledger, audited); super only', async () => {
    const { admin, planId, c } = await setup();
    const a = await startOrder(c, { planId });
    const c2 = await person(app, 'client');
    const b = await startOrder(c2, { planId });
    await verify(c2, b.order.id, goodVerify(b.checkout.orderId, 'pay_LIST'));
    const page1 = await admin.get('/v1/admin/payments?limit=1');
    expect(page1.status).toBe(200);
    expect(page1.body.items.map((x: { id: string }) => x.id)).toEqual([b.order.id]);
    const page2 = await admin.get(`/v1/admin/payments?limit=1&cursor=${page1.body.nextCursor}`);
    expect(page2.body.items.map((x: { id: string }) => x.id)).toEqual([a.order.id]);
    const granted = await admin.get('/v1/admin/payments?status=granted');
    expect(granted.body.items).toHaveLength(1);
    expect(granted.body.items[0]).toMatchObject({ userId: c2.id, providerPaymentId: '****y_LIST' });
    const one = await admin.get(`/v1/admin/payments/${b.order.id}`);
    expect(one.body.ledger.map((l: { kind: string }) => l.kind)).toEqual([
      'order_created',
      'payment_captured',
      'granted',
    ]);
    expect((await admin.get(`/v1/admin/payments/${randomUUID()}`)).status).toBe(404);
    const mod = asAdmin(await signedInAdmin(app, ['moderator']));
    expect((await mod.get('/v1/admin/payments')).status).toBe(403);
    expect((await mod.get(`/v1/admin/payments/${a.order.id}`)).status).toBe(403);
    expect(
      (await mod.post(`/v1/admin/payments/${a.order.id}/refund`, { reason: 'x y z' })).status,
    ).toBe(403);
    const appUser = await request(app)
      .get('/v1/admin/payments')
      .set('authorization', `Bearer ${c.token}`);
    expect(appUser.status).toBe(401);
    // a pending order cannot be refunded
    const pend = await admin.post(`/v1/admin/payments/${a.order.id}/refund`, { reason: 'test' });
    expect(pend.body.error.code).toBe('ORDER_NOT_REFUNDABLE');
  });
});

describe('admin payments list (filters, summary, masking, subscriptions, CSV)', () => {
  const failed = (orderId: string, paymentId: string, amount = 19900) => ({
    event: 'payment.failed',
    payload: {
      payment: { entity: { id: paymentId, order_id: orderId, amount, status: 'failed' } },
    },
  });
  type Item = Record<string, unknown> & { id: string; user: { id: string } };

  /** c: PCT20 paid; c2: one failed + one paid then refunded; a1: FREE100 (no Razorpay). */
  async function scene() {
    const { admin, planId, c } = await setup();
    await db
      .updateTable('users')
      .set({ email: 'priya.client@example.com', full_name: 'Priya Sharma' })
      .where('id', '=', c.id)
      .execute();
    const adv = await admin.post('/v1/admin/plans', {
      name: 'Adv Pro',
      pricePaise: 49900,
      billingPeriod: 'monthly',
      audience: 'advocate',
      entitlements: {},
    });
    expect(adv.status).toBe(201);
    const advPlanId = adv.body.id as string;
    const pct = await admin.post('/v1/admin/coupons', {
      code: 'PCT20',
      kind: 'percent',
      value: 20,
      maxDiscountPaise: 10000,
      planIds: [planId],
    });
    const free = await admin.post('/v1/admin/coupons', {
      code: 'FREE100',
      kind: 'percent',
      value: 100,
      planIds: [advPlanId],
    });
    expect([pct.status, free.status]).toEqual([201, 201]);

    const o1 = await startOrder(c, { planId, couponCode: 'PCT20' });
    expect(
      (await verify(c, o1.order.id, goodVerify(o1.checkout.orderId, 'pay_AAA111222333'))).status,
    ).toBe(200);

    const c2 = await person(app, 'client', 'Rahul Verma');
    const f = await startOrder(c2, { planId });
    expect((await webhook(failed(f.checkout.orderId, 'pay_FAIL00998877'))).status).toBe(200);
    const o2 = await startOrder(c2, { planId });
    await verify(c2, o2.order.id, goodVerify(o2.checkout.orderId, 'pay_BBB444555666'));
    const ref = await admin.post(`/v1/admin/payments/${o2.order.id}/refund`, {
      reason: 'Asked by user',
    });
    expect(ref.status, JSON.stringify(ref.body)).toBe(200);

    const a1 = await person(app, 'advocate', 'Adv Kumar');
    const g = await startOrder(a1, { planId: advPlanId, couponCode: 'FREE100' });
    expect(g.checkout).toBeNull();
    return {
      admin,
      planId,
      advPlanId,
      c,
      c2,
      a1,
      ids: { o1: o1.order.id, failed: f.order.id, o2: o2.order.id, free: g.order.id },
      coupons: { pct: pct.body.id as string, free: free.body.id as string },
    };
  }
  const idsOf = (b: { items: Item[] }) => b.items.map((x) => x.id);

  it('items, masking, summary math, filters, audited; super only', async () => {
    const s = await scene();
    const all = await s.admin.get('/v1/admin/payments');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(idsOf(all.body)).toEqual([s.ids.free, s.ids.o2, s.ids.failed, s.ids.o1]);
    expect(all.body.summary).toEqual({
      orders: 4,
      byStatus: { created: 0, paid: 0, granted: 2, failed: 1, refunded: 1, expired: 0 },
      successful: 3,
      grossPaise: String(19900 + 19900 + 49900),
      discountPaise: String(3980 + 49900),
      collectedPaise: String(15920 + 19900),
      refundedPaise: '19900',
      netPaise: '15920',
    });
    const text = JSON.stringify(all.body);
    for (const full of [
      'pay_AAA111222333',
      'pay_BBB444555666',
      'order_TEST',
      'rfnd_TEST',
      'priya.client@',
      s.c.phone,
    ]) {
      expect(text).not.toContain(full);
    }
    const one = all.body.items.find((x: Item) => x.id === s.ids.o1);
    expect(one).toMatchObject({
      status: 'granted',
      paidVia: 'razorpay',
      originalPaise: '19900',
      discountPaise: '3980',
      finalPaise: '15920',
      providerPaymentId: '****222333',
      user: {
        id: s.c.id,
        name: 'Priya Sharma',
        role: 'client',
        phone: `******${s.c.phone.slice(-4)}`,
        email: 'p***@example.com',
      },
      plan: {
        id: s.planId,
        name: 'Test Plan',
        period: 'monthly',
        audience: 'client',
        pricePaise: '19900',
      },
      coupon: { id: s.coupons.pct, code: 'PCT20', discountPaise: '3980' },
      subscription: { status: 'active', active: true },
      refund: null,
    });
    expect(one.providerOrderId).toMatch(/^\*{4}.{6}$/);
    expect(one.subscription.validUntil).not.toBeNull();
    const refunded = all.body.items.find((x: Item) => x.id === s.ids.o2);
    expect(refunded).toMatchObject({
      status: 'refunded',
      coupon: null,
      subscription: { status: 'refunded', active: false },
      refund: { refundId: '****_TEST1', amountPaise: '19900', reason: 'Asked by user' },
    });
    const free = all.body.items.find((x: Item) => x.id === s.ids.free);
    expect(free).toMatchObject({
      paidVia: 'coupon-100',
      provider: 'none',
      finalPaise: '0',
      providerOrderId: null,
    });
    expect(all.body.items.find((x: Item) => x.id === s.ids.failed)).toMatchObject({
      status: 'failed',
      subscription: null,
    });
    expect(all.body.items.find((x: Item) => x.id === s.ids.failed).failedAt).not.toBeNull();

    const f = async (qs: string) => {
      const r = await s.admin.get(`/v1/admin/payments?${qs}`);
      expect(r.status, `${qs} ${JSON.stringify(r.body)}`).toBe(200);
      return r.body as { items: Item[]; summary: { orders: number; netPaise: string } };
    };
    expect(idsOf(await f('status=failed'))).toEqual([s.ids.failed]);
    expect(idsOf(await f('provider=coupon-100'))).toEqual([s.ids.free]);
    expect(idsOf(await f('provider=razorpay'))).toEqual([s.ids.o2, s.ids.failed, s.ids.o1]);
    expect(idsOf(await f('couponCode=pct20'))).toEqual([s.ids.o1]);
    expect(idsOf(await f(`couponId=${s.coupons.free}`))).toEqual([s.ids.free]);
    expect(idsOf(await f(`planId=${s.advPlanId}`))).toEqual([s.ids.free]);
    expect(idsOf(await f('audience=advocate'))).toEqual([s.ids.free]);
    expect(idsOf(await f(`userId=${s.c2.id}`))).toEqual([s.ids.o2, s.ids.failed]);
    expect(idsOf(await f('q=priya'))).toEqual([s.ids.o1]);
    expect(idsOf(await f('q=CLIENT%40example'))).toEqual([s.ids.o1]);
    expect(idsOf(await f(`q=${s.c2.phone.slice(-6)}`))).toEqual([s.ids.o2, s.ids.failed]);
    expect(idsOf(await f('q=100%25'))).toEqual([]); // % is literal
    const c2only = await f(`userId=${s.c2.id}`);
    expect(c2only.summary).toMatchObject({ orders: 2, successful: 1, netPaise: '0' });
    const future = await f(`from=${new Date(Date.now() + 3_600_000).toISOString()}`);
    expect(future.items).toEqual([]);
    expect(future.summary).toMatchObject({ orders: 0, netPaise: '0' });
    expect((await f(`to=${new Date(Date.now() - 3_600_000).toISOString()}`)).items).toEqual([]);
    expect(idsOf(await f(`from=${new Date(Date.now() - 3_600_000).toISOString()}`))).toHaveLength(
      4,
    );
    // paging keeps the summary of the whole filter
    const p1 = await f('limit=3');
    expect(idsOf(p1)).toEqual([s.ids.free, s.ids.o2, s.ids.failed]);
    const p2 = await f(`limit=3&cursor=${(p1 as unknown as { nextCursor: string }).nextCursor}`);
    expect(idsOf(p2)).toEqual([s.ids.o1]);
    expect(p2.summary.orders).toBe(4);

    for (const bad of [
      'status=bogus',
      'provider=stripe',
      'audience=admin',
      'from=yesterday',
      'planId=x',
      'nope=1',
    ]) {
      const r = await s.admin.get(`/v1/admin/payments?${bad}`);
      expect(r.status, bad).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
    }

    const detail = await s.admin.get(`/v1/admin/payments/${s.ids.o2}`);
    expect(detail.body).toMatchObject({ status: 'refunded', refund: { reason: 'Asked by user' } });
    expect(
      detail.body.ledger.map((l: { kind: string; providerRef: string | null }) => [
        l.kind,
        l.providerRef,
      ]),
    ).toEqual([
      ['order_created', null],
      ['payment_captured', '****555666'],
      ['granted', null],
      ['refunded', '****_TEST1'],
    ]);

    const audits = await db
      .selectFrom('audit_logs')
      .select(['action', 'meta'])
      .where('action', 'in', ['payment.list', 'payment.view'])
      .orderBy('created_at')
      .execute();
    expect(audits.filter((a) => a.action === 'payment.list')).toHaveLength(19);
    expect(audits.at(-1)!.action).toBe('payment.view');
    expect(audits.map((a) => a.meta)).toContainEqual({ filters: { status: 'failed' }, count: 1 });
  });

  it('user subscriptions: plan history with source order, paging, 404, audited', async () => {
    const s = await scene();
    // c's first plan ends; then c buys again without a coupon
    await db
      .updateTable('plan_subscriptions')
      .set({ status: 'expired', ended_at: new Date() })
      .where('user_id', '=', s.c.id)
      .execute();
    const again = await startOrder(s.c, { planId: s.planId });
    await verify(s.c, again.order.id, goodVerify(again.checkout.orderId, 'pay_CCC777888999'));

    const r = await s.admin.get(`/v1/admin/users/${s.c.id}/subscriptions`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items).toHaveLength(2);
    expect(r.body.items[0]).toMatchObject({
      plan: { id: s.planId, name: 'Test Plan', period: 'monthly', audience: 'client' },
      status: 'active',
      active: true,
      pricePaise: '19900',
      paidPaise: '19900',
      source: {
        orderId: again.order.id,
        orderStatus: 'granted',
        couponCode: null,
        paidVia: 'razorpay',
      },
    });
    expect(r.body.items[1]).toMatchObject({
      status: 'expired',
      active: false,
      paidPaise: '15920',
      source: { orderId: s.ids.o1, couponCode: 'PCT20' },
    });
    // the payments list links the same subscription
    const list = await s.admin.get(`/v1/admin/payments?userId=${s.c.id}`);
    expect(list.body.items[0].subscription.id).toBe(r.body.items[0].id);

    const p1 = await s.admin.get(`/v1/admin/users/${s.c.id}/subscriptions?limit=1`);
    const p2 = await s.admin.get(
      `/v1/admin/users/${s.c.id}/subscriptions?limit=1&cursor=${p1.body.nextCursor}`,
    );
    expect([...p1.body.items, ...p2.body.items].map((x: Item) => x.id)).toEqual(
      r.body.items.map((x: Item) => x.id),
    );
    expect(p2.body.nextCursor).toBeNull();

    const refunded = await s.admin.get(`/v1/admin/users/${s.c2.id}/subscriptions`);
    expect(refunded.body.items).toMatchObject([
      { status: 'refunded', active: false, source: { orderStatus: 'refunded' } },
    ]);
    const free = await s.admin.get(`/v1/admin/users/${s.a1.id}/subscriptions`);
    expect(free.body.items).toMatchObject([
      { paidPaise: '0', source: { paidVia: 'coupon-100', couponCode: 'FREE100' } },
    ]);
    expect((await s.admin.get(`/v1/admin/users/${randomUUID()}/subscriptions`)).status).toBe(404);
    expect((await s.admin.get('/v1/admin/users/x/subscriptions')).status).toBe(400);
    const audits = await db
      .selectFrom('audit_logs')
      .select(['target_id'])
      .where('action', '=', 'user.subscriptions.view')
      .execute();
    expect(audits.map((a) => a.target_id)).toContain(s.c.id);
  });

  it('CSV export: filtered, masked, formula-safe, audited', async () => {
    const s = await scene();
    await db
      .updateTable('users')
      .set({ full_name: '=HYPERLINK("x")' })
      .where('id', '=', s.c2.id)
      .execute();
    const r = await s.admin.get('/v1/admin/payments/export.csv?provider=razorpay');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/csv/);
    expect(r.headers['content-disposition']).toContain('payments.csv');
    const lines = r.text.trim().split('\r\n');
    expect(lines[0]).toBe(
      'orderId,createdAt,status,paidVia,userName,userRole,userPhone,userEmail,plan,period,originalPaise,discountPaise,finalPaise,couponCode,razorpayOrderId,razorpayPaymentId,paidAt,grantedAt,refundedAt,validUntil',
    );
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain(s.ids.o2);
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(r.text).toContain('****222333');
    expect(r.text).not.toContain('pay_AAA111222333');
    expect(r.text).not.toContain(s.c.phone);
    const a = await db
      .selectFrom('audit_logs')
      .select('meta')
      .where('action', '=', 'payment.export')
      .execute();
    expect(a.map((x) => x.meta)).toEqual([{ filters: { provider: 'razorpay' }, count: 3 }]);
  });

  it('non-super → 403; app token / none → 401', async () => {
    const { c } = await setup();
    const paths = [
      '/v1/admin/payments',
      '/v1/admin/payments/export.csv',
      `/v1/admin/payments/${randomUUID()}`,
      `/v1/admin/users/${c.id}/subscriptions`,
    ];
    for (const role of ['moderator', 'verifier'] as const) {
      const a = asAdmin(await signedInAdmin(app, [role]));
      for (const p of paths) expect((await a.get(p)).status, `${role} ${p}`).toBe(403);
    }
    for (const p of paths) {
      expect((await request(app).get(p).set('authorization', `Bearer ${c.token}`)).status).toBe(
        401,
      );
      expect((await request(app).get(p)).status).toBe(401);
    }
    expect(
      await db.selectFrom('audit_logs').select('id').where('action', 'like', 'payment.%').execute(),
    ).toEqual([]);
  });
});

describe('PAYMENTS_PROVIDER', () => {
  it('none (default, log alias, unknown, razorpay without keys): no sales, webhook 401', async () => {
    setPaymentProviderForTests(null); // the real switch: no keys in tests
    const warn = vi.spyOn(logger, 'warn');
    expect(paymentProvider('none')).toMatchObject({ name: 'none', available: false });
    expect(paymentProvider('log')).toMatchObject({ name: 'none', available: false });
    expect(paymentProvider('stripe')).toMatchObject({ name: 'none', available: false });
    expect(paymentProvider('razorpay')).toMatchObject({ name: 'none', available: false });
    expect(warn.mock.calls.map((c) => String(c[1])).join(' ')).toContain('PAYMENTS_PROVIDER');
    const { planId, c } = await setup();
    const r = await request(app)
      .post('/v1/payments/orders')
      .set('authorization', `Bearer ${c.token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ planId });
    expect(r.body.error.code).toBe('PAYMENTS_NOT_ENABLED');
    const w = await webhook(captured('order_X', 'pay_X'));
    expect(w.status).toBe(401);
  });

  it('Razorpay HTTP client (mocked fetch): auth, body, errors without secrets in logs', async () => {
    const error = vi.spyOn(logger, 'error');
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ id: 'order_MOCK1' }), { status: 200 }),
    );
    const p = createRazorpayProvider({
      keyId: 'rzp_test_ID',
      keySecret: 'SECRET_VALUE_1',
      webhookSecret: 'WH_SECRET',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(
      await p.createOrder({ amountPaise: 19900n, receipt: 'r1', notes: { orderId: 'r1' } }),
    ).toEqual({ id: 'order_MOCK1' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.razorpay.com/v1/orders');
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('rzp_test_ID:SECRET_VALUE_1').toString('base64')}`,
    );
    expect(JSON.parse(init.body as string)).toEqual({
      amount: 19900,
      currency: 'INR',
      receipt: 'r1',
      notes: { orderId: 'r1' },
    });
    fetchImpl.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR' } }), { status: 400 }),
    );
    await expect(p.refund('pay_1', 100n, {})).rejects.toMatchObject({
      status: 502,
      code: 'PAYMENT_PROVIDER_ERROR',
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET_VALUE_1');
    expect(p.verifyPayment('o1', 'p1', sign('o1', 'p1', 'SECRET_VALUE_1'))).toBe(true);
    expect(p.verifyPayment('o1', 'p1', sign('o1', 'p2', 'SECRET_VALUE_1'))).toBe(false);
    expect(p.verifyWebhook(Buffer.from('{}'), 'nothex')).toBe(false);
  });

  it('ledger rows from payments are never updated', async () => {
    const { planId, c } = await setup();
    const { order } = await startOrder(c, { planId });
    await expect(
      db
        .updateTable('payment_ledger')
        .set({ kind: 'granted' })
        .where('order_id', '=', order.id)
        .execute(),
    ).rejects.toThrow(/never changed/);
    await expect(sql`delete from payment_ledger`.execute(db)).rejects.toThrow(/never changed/);
  });
});

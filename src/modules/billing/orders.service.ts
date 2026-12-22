import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { paymentProvider } from '../../lib/providers/payments.js';
import type { Executor } from '../auth/auth.repo.js';
import type { Audience } from './catalog.js';
import { applyCoupon } from './coupons.service.js';
import { planForSale } from './plans.service.js';
import type { CreateOrderBody, Order } from './plans.schemas.js';

/**
 * Orders and grants (plans/22-monetisation-recording.md). The server sets every amount. A plan is
 * granted EXACTLY ONCE per order (`fulfilOrder`, order row locked, ledger op_keys unique).
 * Every order event is a payment_ledger row; those rows never change.
 */
export const ORDER_TTL_MIN = 30;

type OrderRow = {
  id: string;
  user_id: string;
  plan_id: string;
  coupon_id: string | null;
  coupon_code: string | null;
  price_paise: string;
  discount_paise: string;
  amount_paise: string;
  plan_snapshot: unknown;
  provider: string;
  provider_order_id: string | null;
  provider_payment_id: string | null;
  status: string;
  expires_at: Date;
  paid_at: Date | null;
  granted_at: Date | null;
  refunded_at: Date | null;
  created_at: Date;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const toOrder = (r: OrderRow): Order => ({
  id: r.id,
  planId: r.plan_id,
  planName: String((r.plan_snapshot as { name?: string } | null)?.name ?? ''),
  status: r.status as Order['status'],
  pricePaise: String(r.price_paise),
  discountPaise: String(r.discount_paise),
  amountPaise: String(r.amount_paise),
  currency: 'INR',
  couponCode: r.coupon_code,
  provider: r.provider as Order['provider'],
  expiresAt: r.expires_at.toISOString(),
  paidAt: iso(r.paid_at),
  grantedAt: iso(r.granted_at),
  refundedAt: iso(r.refunded_at),
  createdAt: r.created_at.toISOString(),
});

/** Payment ids in logs: first 4 + last 4 only. */
export const mask = (id: string | null | undefined) =>
  !id ? null : id.length <= 8 ? '****' : `${id.slice(0, 4)}…${id.slice(-4)}`;

export async function writeLedger(
  ex: Executor,
  row: {
    orderId: string;
    userId: string;
    kind:
      'order_created' | 'payment_captured' | 'payment_failed' | 'granted' | 'refunded' | 'expired';
    amountPaise: string | bigint;
    provider: string;
    providerRef?: string | null;
    opKey: string;
  },
): Promise<boolean> {
  const out = await ex
    .insertInto('payment_ledger')
    .values({
      order_id: row.orderId,
      user_id: row.userId,
      kind: row.kind,
      amount_paise: String(row.amountPaise),
      provider: row.provider,
      provider_ref: row.providerRef ?? null,
      op_key: row.opKey,
    })
    .onConflict((oc) => oc.column('op_key').doNothing())
    .returning('id')
    .executeTakeFirst();
  return out !== undefined;
}

const orderNotFound = () => AppError.notFound('Order not found.');

async function hasActivePlan(ex: Executor, userId: string): Promise<boolean> {
  const row = await ex
    .selectFrom('plan_subscriptions')
    .select('id')
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', sql<Date>`now()`)]))
    .executeTakeFirst();
  return row !== undefined;
}

const endsAtFor = (period: string) =>
  period === 'monthly'
    ? sql<Date>`now() + interval '1 month'`
    : period === 'yearly'
      ? sql<Date>`now() + interval '1 year'`
      : null;

/**
 * Grants the order's plan, once. Call with the order id inside a transaction. `payment` = the
 * captured payment (verify or webhook); omitted for a 100% coupon. Returns true when this call
 * granted it; false when it was already granted / refunded (or the amount did not match).
 */
export async function fulfilOrder(
  trx: Executor,
  orderId: string,
  payment?: { paymentId: string; amountPaise: bigint },
): Promise<boolean> {
  const o = await trx
    .selectFrom('payment_orders')
    .selectAll()
    .where('id', '=', orderId)
    .forUpdate()
    .executeTakeFirst();
  if (!o) return false;
  if (o.status === 'granted' || o.status === 'refunded') return false;
  if (payment) {
    await writeLedger(trx, {
      orderId: o.id,
      userId: o.user_id,
      kind: 'payment_captured',
      amountPaise: payment.amountPaise,
      provider: o.provider,
      providerRef: payment.paymentId,
      opKey: `captured:${payment.paymentId}`,
    });
    await trx
      .updateTable('payment_orders')
      .set({
        status: 'paid',
        provider_payment_id: payment.paymentId,
        paid_at: sql<Date>`coalesce(paid_at, now())`,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', o.id)
      .execute();
    if (payment.amountPaise !== BigInt(o.amount_paise)) {
      // Never grant on a wrong amount; the payment stays recorded for a manual refund.
      logger.error(
        { orderId: o.id, paymentId: mask(payment.paymentId) },
        'payment amount differs from the order: not granted',
      );
      return false;
    }
  }
  const snapshot = o.plan_snapshot as { billingPeriod: string };
  // A plan bought while another was active (a race): the older one ends now.
  await trx
    .updateTable('plan_subscriptions')
    .set({ status: 'expired', ended_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
    .where('user_id', '=', o.user_id)
    .where('status', '=', 'active')
    .execute();
  await trx
    .insertInto('plan_subscriptions')
    .values({
      user_id: o.user_id,
      plan_id: o.plan_id,
      order_id: o.id,
      price_paise: o.price_paise,
      paid_paise: o.amount_paise,
      plan_snapshot: JSON.stringify(o.plan_snapshot),
      ends_at: endsAtFor(snapshot.billingPeriod),
    })
    .execute();
  if (o.coupon_id) {
    await trx
      .insertInto('coupon_redemptions')
      .values({
        coupon_id: o.coupon_id,
        user_id: o.user_id,
        order_id: o.id,
        discount_paise: o.discount_paise,
      })
      .onConflict((oc) => oc.column('order_id').doNothing())
      .execute();
  }
  await writeLedger(trx, {
    orderId: o.id,
    userId: o.user_id,
    kind: 'granted',
    amountPaise: o.amount_paise,
    provider: o.provider,
    opKey: `granted:${o.id}`,
  });
  await trx
    .updateTable('payment_orders')
    .set({ status: 'granted', granted_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
    .where('id', '=', o.id)
    .execute();
  return true;
}

export interface Checkout {
  provider: 'razorpay';
  keyId: string;
  orderId: string;
  amountPaise: string;
  currency: 'INR';
  name: string;
  description: string;
}

/**
 * POST /v1/payments/orders. 100% coupon → granted at once without a payment provider (ledger rows
 * of amount 0). Anything to pay with PAYMENTS_PROVIDER=none → 422 PAYMENTS_NOT_ENABLED.
 */
export async function createOrder(
  userId: string,
  role: Audience,
  b: CreateOrderBody,
): Promise<{ order: Order; checkout: Checkout | null }> {
  const provider = paymentProvider();
  const result = await db.transaction().execute(async (trx) => {
    await trx.selectFrom('users').select('id').where('id', '=', userId).forUpdate().execute();
    const plan = await planForSale(trx, b.planId, role);
    const price = BigInt(plan.price_paise);
    const coupon = b.couponCode
      ? await applyCoupon(trx, userId, plan.id, price, b.couponCode, true)
      : null;
    // after the coupon check, so a used coupon names that reason first
    if (await hasActivePlan(trx, userId)) {
      throw AppError.conflict(
        'SUBSCRIPTION_ACTIVE',
        'You already have an active plan. You can buy again when it ends.',
      );
    }
    const discount = coupon?.discountPaise ?? 0n;
    const amount = price - discount;
    const free = amount === 0n;
    if (!free && (!provider.available || !provider.createOrder || !provider.keyId)) {
      throw AppError.businessRule(
        'PAYMENTS_NOT_ENABLED',
        'Online payments are not available yet. Please try again later.',
      );
    }
    const row = await trx
      .insertInto('payment_orders')
      .values({
        user_id: userId,
        plan_id: plan.id,
        coupon_id: coupon?.couponId ?? null,
        coupon_code: coupon?.code ?? null,
        price_paise: String(price),
        discount_paise: String(discount),
        amount_paise: String(amount),
        plan_snapshot: JSON.stringify({
          name: plan.name,
          billingPeriod: plan.billing_period,
          audience: plan.audience,
          pricePaise: String(price),
          entitlements: plan.entitlements,
        }),
        provider: free ? 'none' : provider.name === 'razorpay' ? 'razorpay' : 'none',
        expires_at: sql<Date>`now() + make_interval(mins => ${ORDER_TTL_MIN})`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await writeLedger(trx, {
      orderId: row.id,
      userId,
      kind: 'order_created',
      amountPaise: amount,
      provider: free ? 'none' : provider.name,
      opKey: `created:${row.id}`,
    });
    if (free) {
      await fulfilOrder(trx, row.id);
      return { id: row.id, checkout: null };
    }
    // Inside the transaction: if Razorpay fails, no order is left behind.
    const rzp = await provider.createOrder!({
      amountPaise: amount,
      receipt: row.id,
      notes: { orderId: row.id },
    });
    await trx
      .updateTable('payment_orders')
      .set({ provider_order_id: rzp.id })
      .where('id', '=', row.id)
      .execute();
    const checkout: Checkout = {
      provider: 'razorpay',
      keyId: provider.keyId!,
      orderId: rzp.id,
      amountPaise: String(amount),
      currency: 'INR',
      name: 'Advo360',
      description: plan.name,
    };
    return { id: row.id, checkout };
  });
  return { order: await getOrder(userId, result.id), checkout: result.checkout };
}

/** GET /v1/payments/orders/{id}: own orders only (else 404). */
export async function getOrder(userId: string, id: string): Promise<Order> {
  const row = await db
    .selectFrom('payment_orders')
    .selectAll()
    .where('id', '=', id)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!row) throw orderNotFound();
  return toOrder(row as OrderRow);
}

/** Job: orders not paid within 30 min → expired (a ledger row each). */
export async function expirePendingOrders(): Promise<{ expired: number }> {
  let expired = 0;
  const due = await db
    .selectFrom('payment_orders')
    .select('id')
    .where('status', '=', 'created')
    .where('expires_at', '<', sql<Date>`now()`)
    .limit(500)
    .execute();
  for (const { id } of due) {
    await db.transaction().execute(async (trx) => {
      const o = await trx
        .updateTable('payment_orders')
        .set({ status: 'expired', updated_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('status', '=', 'created')
        .returning(['id', 'user_id', 'provider'])
        .executeTakeFirst();
      if (!o) return;
      await writeLedger(trx, {
        orderId: o.id,
        userId: o.user_id,
        kind: 'expired',
        amountPaise: 0n,
        provider: o.provider,
        opKey: `expired:${o.id}`,
      });
      expired += 1;
    });
  }
  return { expired };
}

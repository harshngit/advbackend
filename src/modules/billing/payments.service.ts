import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { paymentProvider } from '../../lib/providers/payments.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { fulfilOrder, getOrder, mask, toOrder, writeLedger } from './orders.service.js';
import type { AdminActor } from './plans.service.js';
import type { AdminPaymentsQuery, Order, RefundBody, VerifyBody } from './plans.schemas.js';

/**
 * Razorpay payments (plans/22-monetisation-recording.md §3). Two ways to learn a payment was made:
 * the app's verify call (Checkout signature) and the signed webhook. Whichever comes first grants
 * the plan; the other is a no-op (`fulfilOrder`: order row locked, unique ledger op_keys).
 */
const signatureInvalid = () =>
  AppError.businessRule('PAYMENT_SIGNATURE_INVALID', 'This payment could not be confirmed.');

/** POST /v1/payments/orders/{id}/verify (own order only). */
export async function verifyPayment(userId: string, id: string, b: VerifyBody): Promise<Order> {
  const order = await db
    .selectFrom('payment_orders')
    .select(['id', 'provider', 'provider_order_id', 'amount_paise', 'status'])
    .where('id', '=', id)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!order) throw AppError.notFound('Order not found.');
  if (order.status === 'granted') return getOrder(userId, id);
  const p = paymentProvider();
  if (order.provider !== 'razorpay' || !p.verifyPayment) {
    throw AppError.businessRule(
      'PAYMENTS_NOT_ENABLED',
      'Online payments are not available yet. Please try again later.',
    );
  }
  if (
    order.provider_order_id !== b.razorpayOrderId ||
    !p.verifyPayment(b.razorpayOrderId, b.razorpayPaymentId, b.razorpaySignature)
  ) {
    logger.warn({ orderId: id, paymentId: mask(b.razorpayPaymentId) }, 'payment signature refused');
    throw signatureInvalid();
  }
  // The signature binds this payment to our order, whose amount the server set.
  await db.transaction().execute((trx) =>
    fulfilOrder(trx, id, {
      paymentId: b.razorpayPaymentId,
      amountPaise: BigInt(order.amount_paise),
    }),
  );
  return getOrder(userId, id);
}

// --- Webhook ---------------------------------------------------------------------------------------

type Entity = Record<string, unknown>;
export interface RazorpayEvent {
  event?: string;
  payload?: { payment?: { entity?: Entity }; refund?: { entity?: Entity } };
}

const str = (v: unknown) => (typeof v === 'string' && v.length <= 100 ? v : null);
const paise = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;

/** Ends the plan bought with this order (refund). */
async function endAccess(trx: Executor, orderId: string) {
  await trx
    .updateTable('plan_subscriptions')
    .set({ status: 'refunded', ended_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
    .where('order_id', '=', orderId)
    .where('status', '=', 'active')
    .execute();
}

async function markRefunded(
  trx: Executor,
  o: { id: string; user_id: string; amount_paise: string; provider: string },
  refundId: string | null,
) {
  await writeLedger(trx, {
    orderId: o.id,
    userId: o.user_id,
    kind: 'refunded',
    amountPaise: o.amount_paise,
    provider: o.provider,
    providerRef: refundId,
    opKey: `refund:${refundId ?? o.id}`,
  });
  await trx
    .updateTable('payment_orders')
    .set({
      status: 'refunded',
      refunded_at: sql<Date>`now()`,
      provider_refund_id: refundId,
      updated_at: sql<Date>`now()`,
    })
    .where('id', '=', o.id)
    .execute();
  await endAccess(trx, o.id);
}

/** One verified, new event, inside the transaction that records it. Unknown → ignored. */
export async function handleRazorpayEvent(trx: Executor, evt: RazorpayEvent): Promise<string> {
  if (evt.event === 'payment.captured' || evt.event === 'payment.failed') {
    const e = evt.payload?.payment?.entity ?? {};
    const paymentId = str(e.id);
    const providerOrderId = str(e.order_id);
    const amount = paise(e.amount);
    if (!paymentId || !providerOrderId || amount === null) return 'ignored';
    const o = await trx
      .selectFrom('payment_orders')
      .select(['id', 'user_id', 'status', 'provider'])
      .where('provider_order_id', '=', providerOrderId)
      .forUpdate()
      .executeTakeFirst();
    if (!o) return 'unknown_order';
    if (evt.event === 'payment.captured') {
      return (await fulfilOrder(trx, o.id, { paymentId, amountPaise: amount }))
        ? 'granted'
        : 'already';
    }
    await writeLedger(trx, {
      orderId: o.id,
      userId: o.user_id,
      kind: 'payment_failed',
      amountPaise: amount,
      provider: o.provider,
      providerRef: paymentId,
      opKey: `failed:${paymentId}`,
    });
    // A failed attempt: the user may still pay this order with another method.
    if (o.status === 'created') {
      await trx
        .updateTable('payment_orders')
        .set({ status: 'failed', failed_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
        .where('id', '=', o.id)
        .execute();
    }
    return 'failed';
  }
  if (evt.event === 'refund.processed') {
    const e = evt.payload?.refund?.entity ?? {};
    const refundId = str(e.id);
    const paymentId = str(e.payment_id);
    if (!refundId || !paymentId) return 'ignored';
    const o = await trx
      .selectFrom('payment_orders')
      .select(['id', 'user_id', 'status', 'amount_paise', 'provider'])
      .where('provider_payment_id', '=', paymentId)
      .forUpdate()
      .executeTakeFirst();
    if (!o) return 'unknown_order';
    if (o.status !== 'granted' && o.status !== 'paid') return 'already';
    await markRefunded(trx, o, refundId);
    return 'refunded';
  }
  return 'ignored';
}

/**
 * Records the event id (deduped) and handles it in ONE transaction: a failure rolls both back, so
 * Razorpay's retry is handled again. Returns false for a duplicate.
 */
export async function receiveRazorpayEvent(eventId: string, evt: RazorpayEvent): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const fresh = await trx
      .insertInto('payment_webhook_events')
      .values({ event_id: eventId, event: String(evt.event ?? '').slice(0, 60) })
      .onConflict((oc) => oc.column('event_id').doNothing())
      .returning('event_id')
      .executeTakeFirst();
    if (!fresh) return false;
    const result = await handleRazorpayEvent(trx, evt);
    await trx
      .updateTable('payment_webhook_events')
      .set({ result })
      .where('event_id', '=', eventId)
      .execute();
    return true;
  });
}

// --- Admin -----------------------------------------------------------------------------------------

type OrderRow = Parameters<typeof toOrder>[0] & { user_id: string; created_text: string };

const toAdminOrder = (r: OrderRow) => ({
  ...toOrder(r),
  userId: r.user_id,
  providerOrderId: r.provider_order_id,
  providerPaymentId: r.provider_payment_id,
});

const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

/** GET /v1/admin/payments: newest first. */
export async function listPayments(q: AdminPaymentsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const rows = await db
    .selectFrom('payment_orders')
    .selectAll()
    .select(sql<string>`created_at::text`.as('created_text'))
    .$if(q.status !== undefined, (qb) => qb.where('status', '=', q.status!))
    .$if(q.userId !== undefined, (qb) => qb.where('user_id', '=', q.userId!))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(created_at, id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit) as OrderRow[];
  const last = page.at(-1);
  return {
    items: page.map(toAdminOrder),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

async function loadAdminOrder(ex: Executor, id: string) {
  const row = await ex
    .selectFrom('payment_orders')
    .selectAll()
    .select(sql<string>`created_at::text`.as('created_text'))
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) throw AppError.notFound('Payment not found.');
  const ledger = await ex
    .selectFrom('payment_ledger')
    .selectAll()
    .where('order_id', '=', id)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return {
    ...toAdminOrder(row as OrderRow),
    ledger: ledger.map((l) => ({
      id: l.id,
      kind: l.kind,
      amountPaise: String(l.amount_paise),
      currency: 'INR' as const,
      provider: l.provider,
      providerRef: l.provider_ref,
      createdAt: new Date(l.created_at).toISOString(),
    })),
  };
}

/** GET /v1/admin/payments/{id}: audited. */
export async function viewPayment(id: string, actor: AdminActor) {
  const out = await loadAdminOrder(db, id);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'payment.view',
    targetType: 'payment_order',
    targetId: id,
    ip: actor.ip,
  });
  return out;
}

/**
 * POST /v1/admin/payments/{id}/refund: full refund through Razorpay; plan access ends at once.
 * A 100% coupon order (amount 0) just ends access. Audited.
 */
export async function refundPayment(id: string, b: RefundBody, actor: AdminActor) {
  return db.transaction().execute(async (trx) => {
    const o = await trx
      .selectFrom('payment_orders')
      .select(['id', 'user_id', 'status', 'amount_paise', 'provider', 'provider_payment_id'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!o) throw AppError.notFound('Payment not found.');
    if (o.status !== 'granted') {
      throw AppError.conflict(
        'ORDER_NOT_REFUNDABLE',
        o.status === 'refunded'
          ? 'This payment is already refunded.'
          : 'Only a granted plan can be refunded.',
        { status: o.status },
      );
    }
    let refundId: string | null = null;
    if (BigInt(o.amount_paise) > 0n) {
      const p = paymentProvider();
      if (o.provider !== 'razorpay' || !p.refund || !o.provider_payment_id) {
        throw AppError.businessRule(
          'PAYMENTS_NOT_ENABLED',
          'Online payments are not enabled, so this payment cannot be refunded here.',
        );
      }
      refundId = (await p.refund(o.provider_payment_id, BigInt(o.amount_paise), { orderId: o.id }))
        .id;
    }
    await markRefunded(trx, o, refundId);
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'payment.refund',
      targetType: 'payment_order',
      targetId: id,
      ip: actor.ip,
      meta: { amountPaise: String(o.amount_paise), reason: b.reason, refundId: mask(refundId) },
    });
    return loadAdminOrder(trx, id);
  });
}

import { type ExpressionBuilder, sql } from 'kysely';
import { db } from '../../db/kysely.js';
import type { DB } from '../../db/types.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { maskEmail, maskPhone } from './coupons.service.js';
import { toOrder } from './orders.service.js';
import type { AdminActor } from './plans.service.js';
import {
  ORDER_STATUSES,
  type AdminOrder,
  type AdminPaymentsQuery,
  type UserSubscription,
  type UserSubscriptionsQuery,
} from './plans.schemas.js';

/**
 * Super-admin payments list, detail, CSV and user plan history (plans/22-payments-list.md).
 * Razorpay ids are masked to the last 6; buyer phone / email are masked.
 */
export const maskRzp = (id: string | null | undefined) => (!id ? null : `****${id.slice(-6)}`);

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const isTime = (v: unknown) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const like = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

type Filters = Omit<AdminPaymentsQuery, 'cursor' | 'limit'>;

function base(ex: Executor, f: Filters) {
  const digits = f.q?.replace(/[\s+\-()]/g, '') ?? '';
  return ex
    .selectFrom('payment_orders as o')
    .innerJoin('users as u', 'u.id', 'o.user_id')
    .$if(f.status !== undefined, (b) => b.where('o.status', '=', f.status!))
    .$if(f.userId !== undefined, (b) => b.where('o.user_id', '=', f.userId!))
    .$if(f.from !== undefined, (b) => b.where('o.created_at', '>=', new Date(f.from!)))
    .$if(f.to !== undefined, (b) => b.where('o.created_at', '<', new Date(f.to!)))
    .$if(f.planId !== undefined, (b) => b.where('o.plan_id', '=', f.planId!))
    .$if(f.couponId !== undefined, (b) => b.where('o.coupon_id', '=', f.couponId!))
    .$if(f.couponCode !== undefined, (b) =>
      b.where(sql<string>`lower(o.coupon_code)`, '=', f.couponCode!.toLowerCase()),
    )
    .$if(f.audience !== undefined, (b) => b.where('u.role', '=', f.audience!))
    .$if(f.provider === 'razorpay', (b) => b.where('o.provider', '=', 'razorpay'))
    .$if(f.provider === 'coupon-100', (b) =>
      b.where('o.provider', '=', 'none').where('o.coupon_code', 'is not', null),
    )
    .$if(f.q !== undefined, (b) =>
      b.where((eb) =>
        eb.or([
          eb('u.full_name', 'ilike', like(f.q!)),
          eb('u.email', 'ilike', like(f.q!)),
          ...(/^\d{3,}$/.test(digits) ? [eb('u.phone_e164', 'like', like(digits))] : []),
        ]),
      ),
    );
}

const refundReason = (eb: ExpressionBuilder<DB & { o: DB['payment_orders'] }, 'o'>) =>
  eb
    .selectFrom('audit_logs as al')
    .select(sql<string>`al.meta->>'reason'`.as('reason'))
    .where('al.action', '=', 'payment.refund')
    .where('al.target_type', '=', 'payment_order')
    .whereRef('al.target_id', '=', sql<string>`o.id::text`)
    .orderBy('al.created_at', 'desc')
    .limit(1)
    .as('refund_reason');

function rows(ex: Executor, f: Filters) {
  return base(ex, f)
    .leftJoin('plan_subscriptions as s', 's.order_id', 'o.id')
    .selectAll('o')
    .select((eb) => [
      sql<string>`o.created_at::text`.as('created_text'),
      'u.full_name',
      'u.role',
      'u.phone_e164',
      'u.email',
      's.id as sub_id',
      's.status as sub_status',
      's.starts_at as sub_from',
      's.ends_at as sub_until',
      's.ended_at as sub_ended',
      sql<boolean>`(s.status = 'active' and (s.ends_at is null or s.ends_at > now()))`.as(
        'sub_active',
      ),
      refundReason(eb),
    ]);
}
type Row = Awaited<ReturnType<ReturnType<typeof rows>['execute']>>[number];

const paidVia = (provider: string, couponCode: string | null) =>
  provider === 'razorpay' ? 'razorpay' : couponCode ? 'coupon-100' : 'none';

function toAdminOrder(r: Row): AdminOrder {
  const snap = (r.plan_snapshot ?? {}) as {
    name?: string;
    billingPeriod?: string;
    audience?: string;
    pricePaise?: string;
  };
  return {
    ...toOrder(r),
    userId: r.user_id,
    providerOrderId: maskRzp(r.provider_order_id),
    providerPaymentId: maskRzp(r.provider_payment_id),
    providerRefundId: maskRzp(r.provider_refund_id),
    failedAt: iso(r.failed_at),
    paidVia: paidVia(r.provider, r.coupon_code),
    originalPaise: String(r.price_paise),
    finalPaise: String(r.amount_paise),
    user: {
      id: r.user_id,
      name: r.full_name ?? '',
      role: r.role,
      phone: maskPhone(r.phone_e164),
      email: maskEmail(r.email),
    },
    plan: {
      id: r.plan_id,
      name: String(snap.name ?? ''),
      period: String(snap.billingPeriod ?? ''),
      audience: String(snap.audience ?? ''),
      pricePaise: String(snap.pricePaise ?? r.price_paise),
    },
    coupon: r.coupon_code
      ? { id: r.coupon_id, code: r.coupon_code, discountPaise: String(r.discount_paise) }
      : null,
    subscription: r.sub_id
      ? {
          id: r.sub_id,
          status: r.sub_status as 'active' | 'expired' | 'refunded',
          active: Boolean(r.sub_active),
          validFrom: r.sub_from!.toISOString(),
          validUntil: iso(r.sub_until),
          endedAt: iso(r.sub_ended),
        }
      : null,
    refund: r.refunded_at
      ? {
          refundedAt: r.refunded_at.toISOString(),
          refundId: maskRzp(r.provider_refund_id),
          amountPaise: String(r.amount_paise),
          reason: r.refund_reason ?? null,
        }
      : null,
  };
}

const filtersOf = (q: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(q).filter(([k, v]) => v !== undefined && k !== 'cursor' && k !== 'limit'),
  );

async function summaryOf(f: Filters) {
  const groups = await base(db, f)
    .select([
      'o.status',
      sql<string>`count(*)`.as('n'),
      sql<string>`coalesce(sum(o.price_paise), 0)`.as('gross'),
      sql<string>`coalesce(sum(o.discount_paise), 0)`.as('discount'),
      sql<string>`coalesce(sum(o.amount_paise), 0)`.as('amount'),
    ])
    .groupBy('o.status')
    .execute();
  const byStatus = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0])) as Record<
    (typeof ORDER_STATUSES)[number],
    number
  >;
  let orders = 0;
  let successful = 0;
  let gross = 0n;
  let discount = 0n;
  let refunded = 0n;
  for (const g of groups) {
    const n = Number(g.n);
    byStatus[g.status as keyof typeof byStatus] = n;
    orders += n;
    if (g.status === 'paid' || g.status === 'granted' || g.status === 'refunded') {
      successful += n;
      gross += BigInt(g.gross);
      discount += BigInt(g.discount);
      if (g.status === 'refunded') refunded += BigInt(g.amount);
    }
  }
  const collected = gross - discount;
  return {
    orders,
    byStatus,
    successful,
    grossPaise: String(gross),
    discountPaise: String(discount),
    collectedPaise: String(collected),
    refundedPaise: String(refunded),
    netPaise: String(collected - refunded),
  };
}

/** GET /v1/admin/payments: newest first, cursor, summary over all pages. Audited. */
export async function listPayments(q: AdminPaymentsQuery, actor: AdminActor) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const found = await rows(db, q)
    .$if(c !== undefined, (b) =>
      b.where(sql<boolean>`(o.created_at, o.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('o.created_at', 'desc')
    .orderBy('o.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = found.slice(0, q.limit);
  const last = page.at(-1);
  const summary = await summaryOf(q);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'payment.list',
    targetType: 'payment_order',
    targetId: null,
    ip: actor.ip,
    meta: { filters: filtersOf(q), count: page.length },
  });
  return {
    items: page.map(toAdminOrder),
    nextCursor: found.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
    summary,
  };
}

/** One order with its read-only ledger rows (provider refs masked). */
export async function loadAdminOrder(ex: Executor, id: string) {
  const row = await rows(ex, {}).where('o.id', '=', id).executeTakeFirst();
  if (!row) throw AppError.notFound('Payment not found.');
  const ledger = await ex
    .selectFrom('payment_ledger')
    .selectAll()
    .where('order_id', '=', id)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return {
    ...toAdminOrder(row),
    ledger: ledger.map((l) => ({
      id: l.id,
      kind: l.kind,
      amountPaise: String(l.amount_paise),
      currency: 'INR' as const,
      provider: l.provider,
      providerRef: maskRzp(l.provider_ref),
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

// --- CSV ------------------------------------------------------------------------------------------

export const CSV_MAX_ROWS = 5000;
const CSV_COLUMNS = [
  'orderId',
  'createdAt',
  'status',
  'paidVia',
  'userName',
  'userRole',
  'userPhone',
  'userEmail',
  'plan',
  'period',
  'originalPaise',
  'discountPaise',
  'finalPaise',
  'couponCode',
  'razorpayOrderId',
  'razorpayPaymentId',
  'paidAt',
  'grantedAt',
  'refundedAt',
  'validUntil',
] as const;
/** Quotes a cell; a leading = + - @ (spreadsheet formula) gets a ' in front. */
const cell = (v: string | null) => {
  const s = v === null ? '' : /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** GET /v1/admin/payments/export.csv: same filters, newest first, up to 5000 rows. Audited. */
export async function exportPaymentsCsv(f: Filters, actor: AdminActor): Promise<string> {
  const found = await rows(db, f)
    .orderBy('o.created_at', 'desc')
    .orderBy('o.id', 'desc')
    .limit(CSV_MAX_ROWS)
    .execute();
  const lines = found
    .map(toAdminOrder)
    .map((o) =>
      [
        o.id,
        o.createdAt,
        o.status,
        o.paidVia,
        o.user.name,
        o.user.role,
        o.user.phone,
        o.user.email,
        o.plan.name,
        o.plan.period,
        o.originalPaise,
        o.discountPaise,
        o.finalPaise,
        o.couponCode,
        o.providerOrderId,
        o.providerPaymentId,
        o.paidAt,
        o.grantedAt,
        o.refundedAt,
        o.subscription?.validUntil ?? null,
      ]
        .map(cell)
        .join(','),
    );
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'payment.export',
    targetType: 'payment_order',
    targetId: null,
    ip: actor.ip,
    meta: { filters: filtersOf(f), count: found.length },
  });
  return [CSV_COLUMNS.join(','), ...lines].join('\r\n') + '\r\n';
}

// --- A user's plan history -------------------------------------------------------------------------

/** GET /v1/admin/users/{id}/subscriptions: newest first, cursor. Audited. */
export async function listUserSubscriptions(
  userId: string,
  q: UserSubscriptionsQuery,
  actor: AdminActor,
): Promise<{ items: UserSubscription[]; nextCursor: string | null }> {
  const user = await db
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .executeTakeFirst();
  if (!user) throw AppError.notFound('User not found.');
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const found = await db
    .selectFrom('plan_subscriptions as s')
    .innerJoin('payment_orders as o', 'o.id', 's.order_id')
    .select([
      's.id',
      's.plan_id',
      's.plan_snapshot',
      's.status',
      's.starts_at',
      's.ends_at',
      's.ended_at',
      's.price_paise',
      's.paid_paise',
      'o.id as order_id',
      'o.status as order_status',
      'o.coupon_code',
      'o.provider',
      sql<string>`s.created_at::text`.as('created_text'),
      sql<boolean>`(s.status = 'active' and (s.ends_at is null or s.ends_at > now()))`.as('active'),
    ])
    .where('s.user_id', '=', userId)
    .$if(c !== undefined, (b) =>
      b.where(sql<boolean>`(s.created_at, s.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('s.created_at', 'desc')
    .orderBy('s.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = found.slice(0, q.limit);
  const last = page.at(-1);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'user.subscriptions.view',
    targetType: 'user',
    targetId: userId,
    ip: actor.ip,
    meta: { count: page.length },
  });
  return {
    items: page.map((r) => {
      const snap = (r.plan_snapshot ?? {}) as {
        name?: string;
        billingPeriod?: string;
        audience?: string;
      };
      return {
        id: r.id,
        plan: {
          id: r.plan_id,
          name: String(snap.name ?? ''),
          period: String(snap.billingPeriod ?? ''),
          audience: String(snap.audience ?? ''),
        },
        status: r.status as UserSubscription['status'],
        active: Boolean(r.active),
        validFrom: r.starts_at.toISOString(),
        validUntil: iso(r.ends_at),
        endedAt: iso(r.ended_at),
        pricePaise: String(r.price_paise),
        paidPaise: String(r.paid_paise),
        source: {
          orderId: r.order_id,
          orderStatus: r.order_status as UserSubscription['source']['orderStatus'],
          couponCode: r.coupon_code,
          paidVia: paidVia(r.provider, r.coupon_code),
        },
      };
    }),
    nextCursor: found.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

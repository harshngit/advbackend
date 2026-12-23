import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import type { Audience } from './catalog.js';
import { type AdminActor, planForSale } from './plans.service.js';
import type {
  AdminCouponsQuery,
  AdminRedemptionsQuery,
  Coupon,
  CreateCouponBody,
  Quote,
  Redemption,
  UpdateCouponBody,
} from './plans.schemas.js';

/**
 * Coupons (plans/22-monetisation-recording.md). Codes are unique ignoring case. A use is counted
 * ONLY after a successful payment or a 100% coupon grant (coupon_redemptions), never at a check.
 */
type CouponRow = {
  id: string;
  code: string;
  kind: string;
  value: string;
  max_discount_paise: string | null;
  valid_from: Date | null;
  valid_to: Date | null;
  total_limit: number | null;
  per_user_limit: number | null;
  plan_ids: string[] | null;
  is_active: boolean;
  assigned_to_user_id: string | null;
  created_at: Date;
  updated_at: Date;
};
type CouponListRow = CouponRow & {
  used_count: string | number | null;
  discount_given: string | null;
  last_used_at: Date | null;
  assignee_name: string | null;
  assignee_enrolment: string | null;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

const toCoupon = (r: CouponListRow): Coupon => ({
  id: r.id,
  code: r.code,
  kind: r.kind as Coupon['kind'],
  value: Number(r.value),
  maxDiscountPaise: r.max_discount_paise === null ? null : String(r.max_discount_paise),
  validFrom: iso(r.valid_from),
  validTo: iso(r.valid_to),
  totalLimit: r.total_limit,
  perUserLimit: r.per_user_limit,
  planIds: r.plan_ids,
  isActive: r.is_active,
  usedCount: Number(r.used_count ?? 0),
  remainingUses:
    r.total_limit === null ? null : Math.max(0, r.total_limit - Number(r.used_count ?? 0)),
  totalDiscountGivenPaise: String(r.discount_given ?? '0'),
  lastUsedAt: iso(r.last_used_at),
  assignedTo: r.assigned_to_user_id
    ? {
        id: r.assigned_to_user_id,
        name: r.assignee_name ?? '',
        enrolmentNo: r.assignee_enrolment,
      }
    : null,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

/** Coupons with usage (redemption rows = final uses) and the assignee. */
const withUsage = (ex: Executor) =>
  ex
    .selectFrom('coupons as c')
    .leftJoin('users as au', 'au.id', 'c.assigned_to_user_id')
    .leftJoin('advocate_profiles as ap', 'ap.user_id', 'c.assigned_to_user_id')
    .selectAll('c')
    .select([
      sql<string>`(select count(*) from coupon_redemptions r where r.coupon_id = c.id)`.as(
        'used_count',
      ),
      sql<string>`(select coalesce(sum(r.discount_paise), 0) from coupon_redemptions r where r.coupon_id = c.id)`.as(
        'discount_given',
      ),
      sql<Date | null>`(select max(r.created_at) from coupon_redemptions r where r.coupon_id = c.id)`.as(
        'last_used_at',
      ),
      'au.full_name as assignee_name',
      'ap.enrolment_no as assignee_enrolment',
    ]);

const couponNotFound = () => AppError.notFound('Coupon not found.');

async function loadCoupon(ex: Executor, id: string): Promise<Coupon> {
  const row = await withUsage(ex).where('c.id', '=', id).executeTakeFirst();
  if (!row) throw couponNotFound();
  return toCoupon(row as CouponListRow);
}

/** The assignee must be an advocate account (not a client, not an admin, not deleted). */
async function assertAssignee(ex: Executor, userId: string | null | undefined) {
  if (!userId) return;
  const u = await ex
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .where('role', '=', 'advocate')
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!u) {
    throw AppError.businessRule(
      'COUPON_ASSIGNEE_NOT_ADVOCATE',
      'A coupon can only be given to an advocate account.',
    );
  }
}

async function assertPlansExist(ex: Executor, ids: string[] | null | undefined) {
  if (!ids?.length) return;
  const found = await ex.selectFrom('plans').select('id').where('id', 'in', ids).execute();
  if (found.length !== new Set(ids).size) {
    throw AppError.validation([
      { location: 'body', path: 'planIds', message: 'Some plans do not exist.', code: 'custom' },
    ]);
  }
}

const codeTaken = () =>
  AppError.conflict('COUPON_CODE_TAKEN', 'A coupon with this code already exists.');

const isUniqueViolation = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';

// --- Admin -----------------------------------------------------------------------------------------

const isIso = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));
const isCount = (v: string | null) => v !== null && /^\d+$/.test(v);

/** GET /v1/admin/coupons (List 1): filters, newest or most used, cursor. Audited. */
export async function listCoupons(
  q: AdminCouponsQuery,
  actor: AdminActor,
): Promise<{ items: Coupon[]; nextCursor: string | null }> {
  const mostUsed = q.sort === 'most_used';
  const after = q.cursor
    ? decodeCursor(q.cursor, [mostUsed ? isCount : isIso, isUuidValue])
    : undefined;
  const used = sql<string>`(select count(*) from coupon_redemptions r where r.coupon_id = c.id)`;
  let qb = withUsage(db)
    .$if(q.assignedTo !== undefined, (b) => b.where('c.assigned_to_user_id', '=', q.assignedTo!))
    .$if(q.assigned !== undefined, (b) =>
      b.where('c.assigned_to_user_id', q.assigned ? 'is not' : 'is', null),
    )
    .$if(q.active !== undefined, (b) => b.where('c.is_active', '=', q.active!))
    .$if(q.q !== undefined, (b) =>
      b.where(
        sql<string>`lower(c.code)`,
        'like',
        `%${q.q!.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`,
      ),
    );
  if (mostUsed) {
    if (after) {
      const n = Number(after[0]);
      qb = qb.where((eb) =>
        eb.or([
          eb(used, '<', String(n)),
          eb.and([eb(used, '=', String(n)), eb('c.id', '<', after[1]!)]),
        ]),
      );
    }
    qb = qb.orderBy(used, 'desc').orderBy('c.id', 'desc');
  } else {
    if (after) {
      const t = new Date(after[0]!);
      qb = qb.where((eb) =>
        eb.or([
          eb('c.created_at', '<', t),
          eb.and([eb('c.created_at', '=', t), eb('c.id', '<', after[1]!)]),
        ]),
      );
    }
    qb = qb.orderBy('c.created_at', 'desc').orderBy('c.id', 'desc');
  }
  const rows = (await qb.limit(q.limit + 1).execute()) as CouponListRow[];
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'coupon.list',
    targetType: 'coupon',
    targetId: null,
    ip: actor.ip,
    meta: { filters: filtersOf(q), count: page.length },
  });
  return {
    items: page.map(toCoupon),
    nextCursor:
      rows.length > q.limit && last
        ? encodeCursor([
            mostUsed ? String(Number(last.used_count ?? 0)) : last.created_at.toISOString(),
            last.id,
          ])
        : null,
  };
}

const filtersOf = (q: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(q).filter(([k, v]) => v !== undefined && k !== 'cursor' && k !== 'limit'),
  );

// --- Redemptions (List 2) ---------------------------------------------------------------------

export const maskPhone = (p: string | null) => (p ? `******${p.slice(-4)}` : null);
export const maskEmail = (e: string | null) => {
  if (!e) return null;
  const at = e.indexOf('@');
  return at < 1 ? '***' : `${e[0]}***${e.slice(at)}`;
};

type RedemptionFilters = {
  couponId?: string;
  assignedTo?: string;
  from?: string;
  to?: string;
};
const redemptionBase = (f: RedemptionFilters) =>
  db
    .selectFrom('coupon_redemptions as r')
    .innerJoin('coupons as c', 'c.id', 'r.coupon_id')
    .$if(f.couponId !== undefined, (b) => b.where('r.coupon_id', '=', f.couponId!))
    .$if(f.assignedTo !== undefined, (b) => b.where('c.assigned_to_user_id', '=', f.assignedTo!))
    .$if(f.from !== undefined, (b) => b.where('r.created_at', '>=', new Date(f.from!)))
    .$if(f.to !== undefined, (b) => b.where('r.created_at', '<', new Date(f.to!)));

/** List 2: who used which coupon; newest first, cursor; summary when `assignedTo` is given. Audited. */
export async function listRedemptions(
  q: AdminRedemptionsQuery,
  actor: AdminActor,
): Promise<{
  items: Redemption[];
  nextCursor: string | null;
  summary?: {
    couponsGiven: number;
    totalRedemptions: number;
    uniqueUsers: number;
    totalDiscountGivenPaise: string;
  };
}> {
  if (q.couponId) {
    const c = await db
      .selectFrom('coupons')
      .select('id')
      .where('id', '=', q.couponId)
      .executeTakeFirst();
    if (!c) throw couponNotFound();
  }
  const after = q.cursor ? decodeCursor(q.cursor, [isIso, isUuidValue]) : undefined;
  const rows = await redemptionBase(q)
    .innerJoin('users as u', 'u.id', 'r.user_id')
    .innerJoin('payment_orders as o', 'o.id', 'r.order_id')
    .innerJoin('plans as p', 'p.id', 'o.plan_id')
    .select([
      'r.id',
      'r.coupon_id',
      'c.code',
      'u.id as user_id',
      'u.full_name',
      'u.role',
      'u.phone_e164',
      'u.email',
      'p.id as plan_id',
      'p.name as plan_name',
      'o.id as order_id',
      'o.price_paise',
      'r.discount_paise',
      'o.amount_paise',
      'o.status',
      'r.created_at',
    ])
    .$if(after !== undefined, (b) =>
      b.where((eb) =>
        eb.or([
          eb('r.created_at', '<', new Date(after![0]!)),
          eb.and([eb('r.created_at', '=', new Date(after![0]!)), eb('r.id', '<', after![1]!)]),
        ]),
      ),
    )
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  let summary;
  if (q.assignedTo) {
    const [given, agg] = await Promise.all([
      db
        .selectFrom('coupons')
        .select(sql<string>`count(*)`.as('n'))
        .where('assigned_to_user_id', '=', q.assignedTo)
        .executeTakeFirstOrThrow(),
      redemptionBase(q)
        .select([
          sql<string>`count(*)`.as('total'),
          sql<string>`count(distinct r.user_id)`.as('users'),
          sql<string>`coalesce(sum(r.discount_paise), 0)`.as('discount'),
        ])
        .executeTakeFirstOrThrow(),
    ]);
    summary = {
      couponsGiven: Number(given.n),
      totalRedemptions: Number(agg.total),
      uniqueUsers: Number(agg.users),
      totalDiscountGivenPaise: String(agg.discount),
    };
  }
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'coupon.redemptions.list',
    targetType: 'coupon',
    targetId: q.couponId ?? null,
    ip: actor.ip,
    meta: { filters: filtersOf(q), count: page.length },
  });
  return {
    items: page.map((r) => ({
      id: r.id,
      couponId: r.coupon_id,
      couponCode: r.code,
      user: {
        id: r.user_id,
        name: r.full_name ?? '',
        role: r.role as 'client' | 'advocate',
        phone: maskPhone(r.phone_e164),
        email: maskEmail(r.email),
      },
      plan: { id: r.plan_id, name: r.plan_name },
      orderId: r.order_id,
      originalPaise: String(r.price_paise),
      discountPaise: String(r.discount_paise),
      finalPaise: String(r.amount_paise),
      paymentStatus: r.status as Redemption['paymentStatus'],
      usedAt: r.created_at.toISOString(),
    })),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
    ...(summary && { summary }),
  };
}

/** POST /v1/admin/coupons */
export async function createCoupon(b: CreateCouponBody, actor: AdminActor): Promise<Coupon> {
  return db.transaction().execute(async (trx) => {
    await assertPlansExist(trx, b.planIds);
    await assertAssignee(trx, b.assignedToUserId);
    const taken = await trx
      .selectFrom('coupons')
      .select('id')
      .where(sql<string>`lower(code)`, '=', b.code.toLowerCase())
      .executeTakeFirst();
    if (taken) throw codeTaken();
    const row = await trx
      .insertInto('coupons')
      .values({
        code: b.code,
        kind: b.kind,
        value: b.value,
        max_discount_paise: b.maxDiscountPaise ?? null,
        valid_from: b.validFrom ?? null,
        valid_to: b.validTo ?? null,
        total_limit: b.totalLimit ?? null,
        per_user_limit: b.perUserLimit ?? null,
        plan_ids: b.planIds ?? null,
        is_active: b.isActive ?? true,
        assigned_to_user_id: b.assignedToUserId ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch((err: unknown) => {
        throw isUniqueViolation(err) ? codeTaken() : err;
      });
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'coupon.create',
      targetType: 'coupon',
      targetId: row.id,
      ip: actor.ip,
      meta: {
        code: b.code,
        kind: b.kind,
        value: b.value,
        planIds: b.planIds ?? null,
        assignedToUserId: b.assignedToUserId ?? null,
      },
    });
    return loadCoupon(trx, row.id);
  });
}

/** PATCH /v1/admin/coupons/{id}: code and kind never change. */
export async function updateCoupon(
  id: string,
  b: UpdateCouponBody,
  actor: AdminActor,
): Promise<Coupon> {
  return db.transaction().execute(async (trx) => {
    const c = await trx
      .selectFrom('coupons')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw couponNotFound();
    if (c.kind === 'percent' && b.value !== undefined && b.value > 100) {
      throw AppError.validation([
        { location: 'body', path: 'value', message: 'A percent coupon is 1–100.', code: 'custom' },
      ]);
    }
    const from = b.validFrom !== undefined ? b.validFrom : iso(c.valid_from);
    const to = b.validTo !== undefined ? b.validTo : iso(c.valid_to);
    if (from && to && Date.parse(from) >= Date.parse(to)) {
      throw AppError.validation([
        { location: 'body', path: 'validTo', message: 'Must be after validFrom.', code: 'custom' },
      ]);
    }
    await assertPlansExist(trx, b.planIds);
    await assertAssignee(trx, b.assignedToUserId);
    await trx
      .updateTable('coupons')
      .set({
        ...(b.value !== undefined && { value: b.value }),
        ...(b.maxDiscountPaise !== undefined && { max_discount_paise: b.maxDiscountPaise }),
        ...(b.validFrom !== undefined && { valid_from: b.validFrom }),
        ...(b.validTo !== undefined && { valid_to: b.validTo }),
        ...(b.totalLimit !== undefined && { total_limit: b.totalLimit }),
        ...(b.perUserLimit !== undefined && { per_user_limit: b.perUserLimit }),
        ...(b.planIds !== undefined && { plan_ids: b.planIds }),
        ...(b.isActive !== undefined && { is_active: b.isActive }),
        ...(b.assignedToUserId !== undefined && { assigned_to_user_id: b.assignedToUserId }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'coupon.update',
      targetType: 'coupon',
      targetId: id,
      ip: actor.ip,
      meta: {
        code: c.code,
        changed: Object.keys(b),
        ...(b.assignedToUserId !== undefined && {
          assignedToUserId: { from: c.assigned_to_user_id, to: b.assignedToUserId },
        }),
      },
    });
    return loadCoupon(trx, id);
  });
}

// --- Quote (app) -----------------------------------------------------------------------------------

const couponError = (code: string, message: string) => AppError.businessRule(code, message);

/**
 * The discount a coupon gives on a price, or 422 with the reason. Percent: rounded down, capped at
 * maxDiscountPaise; fixed above the price → the price (final 0). `lock` = FOR UPDATE (order time).
 */
export async function applyCoupon(
  ex: Executor,
  userId: string,
  planId: string,
  pricePaise: bigint,
  code: string,
  lock = false,
): Promise<{ couponId: string; code: string; discountPaise: bigint }> {
  const c = await ex
    .selectFrom('coupons')
    .selectAll()
    .where(sql<string>`lower(code)`, '=', code.trim().toLowerCase())
    .$if(lock, (qb) => qb.forUpdate())
    .executeTakeFirst();
  if (!c || !c.is_active) throw couponError('COUPON_INVALID', 'This coupon code is not valid.');
  const now = Date.now();
  if (c.valid_from && new Date(c.valid_from).getTime() > now) {
    throw couponError('COUPON_NOT_STARTED', 'This coupon cannot be used yet.');
  }
  if (c.valid_to && new Date(c.valid_to).getTime() <= now) {
    throw couponError('COUPON_EXPIRED', 'This coupon has expired.');
  }
  if (c.plan_ids && !c.plan_ids.includes(planId)) {
    throw couponError('COUPON_NOT_FOR_PLAN', 'This coupon cannot be used for this plan.');
  }
  if (c.total_limit !== null || c.per_user_limit !== null) {
    const used = await ex
      .selectFrom('coupon_redemptions')
      .select([
        (eb) => eb.fn.countAll<string>().as('total'),
        sql<string>`count(*) filter (where user_id = ${userId})`.as('mine'),
      ])
      .where('coupon_id', '=', c.id)
      .executeTakeFirstOrThrow();
    if (c.total_limit !== null && Number(used.total) >= c.total_limit) {
      throw couponError('COUPON_USED_UP', 'This coupon has been fully used.');
    }
    if (c.per_user_limit !== null && Number(used.mine) >= c.per_user_limit) {
      throw couponError('COUPON_ALREADY_USED', 'You have already used this coupon.');
    }
  }
  let discount = c.kind === 'percent' ? (pricePaise * BigInt(c.value)) / 100n : BigInt(c.value);
  if (c.max_discount_paise !== null && discount > BigInt(c.max_discount_paise)) {
    discount = BigInt(c.max_discount_paise);
  }
  if (discount > pricePaise) discount = pricePaise;
  return { couponId: c.id, code: c.code, discountPaise: discount };
}

/** POST /v1/plans/{id}/coupon-check: server-calculated prices. Nothing is counted. */
export async function checkCoupon(
  userId: string,
  role: Audience,
  planId: string,
  code: string,
): Promise<Quote> {
  const plan = await planForSale(db, planId, role);
  const price = BigInt(plan.price_paise);
  const c = await applyCoupon(db, userId, plan.id, price, code);
  return {
    planId: plan.id,
    couponCode: c.code,
    originalPaise: String(price),
    discountPaise: String(c.discountPaise),
    finalPaise: String(price - c.discountPaise),
    currency: 'INR',
  };
}

import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import type { Audience } from './catalog.js';
import { type AdminActor, planForSale } from './plans.service.js';
import type { Coupon, CreateCouponBody, Quote, UpdateCouponBody } from './plans.schemas.js';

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
  created_at: Date;
  updated_at: Date;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

const toCoupon = (r: CouponRow & { used_count?: string | number | null }): Coupon => ({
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
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const withUsage = (ex: Executor) =>
  ex
    .selectFrom('coupons as c')
    .selectAll('c')
    .select((eb) =>
      eb
        .selectFrom('coupon_redemptions as r')
        .select(eb.fn.countAll<string>().as('n'))
        .whereRef('r.coupon_id', '=', 'c.id')
        .as('used_count'),
    );

const couponNotFound = () => AppError.notFound('Coupon not found.');

async function loadCoupon(ex: Executor, id: string): Promise<Coupon> {
  const row = await withUsage(ex).where('c.id', '=', id).executeTakeFirst();
  if (!row) throw couponNotFound();
  return toCoupon(row as CouponRow);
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

/** GET /v1/admin/coupons: newest first, with usage counts. */
export async function listCoupons(): Promise<Coupon[]> {
  const rows = await withUsage(db).orderBy('c.created_at', 'desc').limit(500).execute();
  return rows.map((r) => toCoupon(r as CouponRow));
}

/** POST /v1/admin/coupons */
export async function createCoupon(b: CreateCouponBody, actor: AdminActor): Promise<Coupon> {
  return db.transaction().execute(async (trx) => {
    await assertPlansExist(trx, b.planIds);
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
      meta: { code: b.code, kind: b.kind, value: b.value, planIds: b.planIds ?? null },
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
      meta: { code: c.code, changed: Object.keys(b) },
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
  let discount =
    c.kind === 'percent' ? (pricePaise * BigInt(c.value)) / 100n : BigInt(c.value);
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

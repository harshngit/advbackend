import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { AppError, type FieldError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import {
  type Audience,
  type Entitlements,
  entitlementsSchema,
  normaliseEntitlements,
} from './catalog.js';
import { currentPlan, usageFor } from './entitlements.js';
import type {
  AdminPlan,
  AdminPlansQuery,
  CreatePlanBody,
  Plan,
  ReorderPlansBody,
  UpdatePlanBody,
} from './plans.schemas.js';

/** Plans (plans/22-monetisation-recording.md): super admin edits, app lists. Audited. */
export interface AdminActor {
  adminId: string;
  ip: string | null;
}

type PlanRow = {
  id: string;
  name: string;
  description: string | null;
  price_paise: string;
  billing_period: string;
  audience: string;
  entitlements: unknown;
  is_free: boolean;
  is_active: boolean;
  sort_order: number;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export const toPlan = (r: PlanRow): Plan => ({
  id: r.id,
  name: r.name,
  description: r.description,
  pricePaise: String(r.price_paise),
  currency: 'INR',
  billingPeriod: r.billing_period as Plan['billingPeriod'],
  audience: r.audience as Audience,
  entitlements: normaliseEntitlements(
    r.audience as Audience,
    (r.entitlements ?? {}) as Entitlements,
  ),
  isFree: r.is_free,
  sortOrder: r.sort_order,
});

const toAdminPlan = (r: PlanRow & { active_subscribers?: string | number }): AdminPlan => ({
  ...toPlan(r),
  isActive: r.is_active,
  archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
  activeSubscribers: Number(r.active_subscribers ?? 0),
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

const planNotFound = () => AppError.notFound('Plan not found.');

/** Entitlements for the audience (catalog.ts), or 400 naming each bad key under `entitlements.`. */
function checkEntitlements(audience: Audience, input: unknown): Entitlements {
  const parsed = entitlementsSchema(audience).safeParse(input);
  if (!parsed.success) {
    const fields: FieldError[] = parsed.error.issues.map((i) => {
      const keys = i.code === 'unrecognized_keys' ? i.keys : [];
      return {
        location: 'body',
        path: ['entitlements', ...(keys.length ? [keys.join(',')] : i.path)].join('.'),
        message:
          i.code === 'unrecognized_keys' ? `Not a ${audience} feature in the catalog.` : i.message,
        code: i.code,
      };
    });
    throw AppError.validation(fields);
  }
  return normaliseEntitlements(audience, parsed.data as Entitlements);
}

const withSubscribers = (ex: Executor) =>
  ex
    .selectFrom('plans as p')
    .selectAll('p')
    .select((eb) =>
      eb
        .selectFrom('plan_subscriptions as s')
        .select(eb.fn.countAll<string>().as('n'))
        .whereRef('s.plan_id', '=', 'p.id')
        .where('s.status', '=', 'active')
        .as('active_subscribers'),
    );

async function loadAdminPlan(ex: Executor, id: string): Promise<AdminPlan> {
  const row = await withSubscribers(ex).where('p.id', '=', id).executeTakeFirst();
  if (!row) throw planNotFound();
  return toAdminPlan(row as PlanRow);
}

// --- Admin -----------------------------------------------------------------------------------------

/** GET /v1/admin/plans */
export async function listPlansForAdmin(q: AdminPlansQuery): Promise<AdminPlan[]> {
  const rows = await withSubscribers(db)
    .$if(q.audience !== undefined, (qb) => qb.where('p.audience', '=', q.audience!))
    .$if(!q.includeArchived, (qb) => qb.where('p.archived_at', 'is', null))
    .orderBy('p.audience')
    .orderBy('p.sort_order')
    .orderBy('p.created_at')
    .execute();
  return rows.map((r) => toAdminPlan(r as PlanRow));
}

/** POST /v1/admin/plans */
export async function createPlan(b: CreatePlanBody, actor: AdminActor): Promise<AdminPlan> {
  const entitlements = checkEntitlements(b.audience, b.entitlements);
  return db.transaction().execute(async (trx) => {
    const last = await trx
      .selectFrom('plans')
      .select((eb) => eb.fn.max('sort_order').as('m'))
      .where('audience', '=', b.audience)
      .executeTakeFirst();
    const row = await trx
      .insertInto('plans')
      .values({
        name: b.name,
        description: b.description ?? null,
        price_paise: b.pricePaise,
        billing_period: b.billingPeriod,
        audience: b.audience,
        entitlements: JSON.stringify(entitlements),
        is_active: b.isActive,
        sort_order: b.sortOrder ?? Number(last?.m ?? 0) + 10,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'plan.create',
      targetType: 'plan',
      targetId: row.id,
      ip: actor.ip,
      meta: { name: b.name, audience: b.audience, pricePaise: b.pricePaise, entitlements },
    });
    return loadAdminPlan(trx, row.id);
  });
}

/** PATCH /v1/admin/plans/{id}: new prices apply to new orders only (orders keep their snapshot). */
export async function updatePlan(
  id: string,
  b: UpdatePlanBody,
  actor: AdminActor,
): Promise<AdminPlan> {
  return db.transaction().execute(async (trx) => {
    const plan = await trx
      .selectFrom('plans')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!plan) throw planNotFound();
    if (plan.archived_at) {
      throw AppError.conflict('PLAN_ARCHIVED', 'This plan is archived and can no longer change.');
    }
    if (plan.is_free) {
      if (b.pricePaise !== undefined && b.pricePaise !== 0) {
        throw AppError.validation([
          {
            location: 'body',
            path: 'pricePaise',
            message: 'The FREE plan stays at 0.',
            code: 'custom',
          },
        ]);
      }
      if (b.isActive === false) {
        throw AppError.conflict('PLAN_FREE_LOCKED', 'The FREE plan is always active.');
      }
    } else if (b.pricePaise === 0) {
      throw AppError.validation([
        {
          location: 'body',
          path: 'pricePaise',
          message: 'A paid plan needs a price above 0.',
          code: 'custom',
        },
      ]);
    }
    const audience = plan.audience as Audience;
    const entitlements =
      b.entitlements !== undefined ? checkEntitlements(audience, b.entitlements) : undefined;
    await trx
      .updateTable('plans')
      .set({
        ...(b.name !== undefined && { name: b.name }),
        ...(b.description !== undefined && { description: b.description }),
        ...(b.pricePaise !== undefined && { price_paise: b.pricePaise }),
        ...(b.billingPeriod !== undefined && { billing_period: b.billingPeriod }),
        ...(entitlements !== undefined && { entitlements: JSON.stringify(entitlements) }),
        ...(b.isActive !== undefined && { is_active: b.isActive }),
        ...(b.sortOrder !== undefined && { sort_order: b.sortOrder }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'plan.update',
      targetType: 'plan',
      targetId: id,
      ip: actor.ip,
      meta: {
        changed: Object.keys(b),
        before: {
          pricePaise: String(plan.price_paise),
          entitlements: plan.entitlements,
          isActive: plan.is_active,
        },
        ...(entitlements !== undefined && { entitlements }),
        ...(b.pricePaise !== undefined && { pricePaise: b.pricePaise }),
      },
    });
    return loadAdminPlan(trx, id);
  });
}

/** POST /v1/admin/plans/{id}/archive: hidden and not for sale; current buyers keep it until expiry. */
export async function archivePlan(id: string, actor: AdminActor): Promise<AdminPlan> {
  return db.transaction().execute(async (trx) => {
    const plan = await trx
      .selectFrom('plans')
      .select(['id', 'is_free', 'archived_at'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!plan) throw planNotFound();
    if (plan.is_free) {
      throw AppError.conflict('PLAN_FREE_LOCKED', 'The FREE plan can be edited, not archived.');
    }
    if (!plan.archived_at) {
      await trx
        .updateTable('plans')
        .set({ archived_at: new Date(), is_active: false, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: actor.adminId,
        action: 'plan.archive',
        targetType: 'plan',
        targetId: id,
        ip: actor.ip,
      });
    }
    return loadAdminPlan(trx, id);
  });
}

/** POST /v1/admin/plans/reorder: the ids in display order (sort_order 10, 20, …). */
export async function reorderPlans(b: ReorderPlansBody, actor: AdminActor): Promise<AdminPlan[]> {
  const ids = [...new Set(b.ids)];
  return db.transaction().execute(async (trx) => {
    const found = await trx
      .selectFrom('plans')
      .select('id')
      .where('id', 'in', ids)
      .where('archived_at', 'is', null)
      .execute();
    if (found.length !== ids.length) throw planNotFound();
    for (const [i, id] of ids.entries()) {
      await trx
        .updateTable('plans')
        .set({ sort_order: (i + 1) * 10, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
    }
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: 'plan.reorder',
      targetType: 'plan',
      targetId: null,
      ip: actor.ip,
      meta: { ids },
    });
    const rows = await withSubscribers(trx)
      .where('p.id', 'in', ids)
      .orderBy('p.sort_order')
      .execute();
    return rows.map((r) => toAdminPlan(r as PlanRow));
  });
}

// --- App -------------------------------------------------------------------------------------------

/** GET /v1/plans: active plans of the caller's audience (FREE included), in the admin's order. */
export async function listPlans(role: Audience): Promise<Plan[]> {
  const rows = await db
    .selectFrom('plans')
    .selectAll()
    .where('audience', '=', role)
    .where('is_active', '=', true)
    .where('archived_at', 'is', null)
    .orderBy('sort_order')
    .orderBy('created_at')
    .execute();
  return rows.map((r) => toPlan(r as PlanRow));
}

/** A plan the caller may buy: active, their audience, not FREE. Else 404 / 422. */
export async function planForSale(ex: Executor, id: string, role: Audience) {
  const plan = await ex
    .selectFrom('plans')
    .selectAll()
    .where('id', '=', id)
    .where('audience', '=', role)
    .where('is_active', '=', true)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (!plan) throw planNotFound();
  if (plan.is_free) {
    throw AppError.businessRule('PLAN_NOT_FOR_SALE', 'The FREE plan is already yours.');
  }
  return plan as PlanRow;
}

/** GET /v1/plans/me */
export async function mySubscription(userId: string) {
  const plan = await currentPlan(db, userId);
  const row = plan.planId
    ? await db.selectFrom('plans').selectAll().where('id', '=', plan.planId).executeTakeFirst()
    : undefined;
  return {
    plan: row ? toPlan(row as PlanRow) : null,
    subscription: plan.subscription
      ? {
          id: plan.subscription.id,
          startsAt: plan.subscription.startsAt,
          validUntil: plan.subscription.endsAt,
          pricePaise: plan.subscription.pricePaise,
          paidPaise: plan.subscription.paidPaise,
        }
      : null,
    usage: await usageFor(db, plan, userId),
  };
}

/** Job: paid plans past their end → expired (the user falls back to FREE). */
export async function expireSubscriptions(): Promise<{ expired: number }> {
  const rows = await db
    .updateTable('plan_subscriptions')
    .set({ status: 'expired', ended_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
    .where('status', '=', 'active')
    .where('ends_at', '<=', sql<Date>`now()`)
    .returning('id')
    .execute();
  return { expired: rows.length };
}

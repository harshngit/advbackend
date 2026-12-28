import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import {
  type Audience,
  ENTITLEMENT_CATALOG,
  type Entitlements,
  type Feature,
  featuresFor,
  limitOf,
} from './catalog.js';

/**
 * Plan limits, checked at the moment of the action (plans/22-monetisation-recording.md).
 * The user's plan = their active paid subscription, else the admin-defined FREE plan of their
 * audience. Limits are read from the CURRENT plan row, so an admin edit applies at once.
 * No plan row at all (never in production: the migration creates both FREE plans) = unlimited.
 */
const MB = 1024 * 1024;

export interface CurrentPlan {
  audience: Audience;
  planId: string | null;
  planName: string | null;
  isFree: boolean;
  entitlements: Entitlements;
  subscription: {
    id: string;
    startsAt: string;
    endsAt: string | null;
    pricePaise: string;
    paidPaise: string;
  } | null;
}

export async function currentPlan(ex: Executor, userId: string): Promise<CurrentPlan> {
  const row = await ex
    .selectFrom('users as u')
    .leftJoin('plan_subscriptions as s', (j) =>
      j
        .onRef('s.user_id', '=', 'u.id')
        .on('s.status', '=', 'active')
        .on((eb) => eb.or([eb('s.ends_at', 'is', null), eb('s.ends_at', '>', sql<Date>`now()`)])),
    )
    .leftJoin('plans as p', (j) =>
      j.on((eb) =>
        eb.or([
          eb('p.id', '=', eb.ref('s.plan_id')),
          eb.and([
            eb('s.id', 'is', null),
            eb('p.is_free', '=', true),
            eb('p.audience', '=', eb.ref('u.role')),
          ]),
        ]),
      ),
    )
    .select([
      'u.role',
      'p.id as plan_id',
      'p.name as plan_name',
      'p.is_free',
      'p.entitlements',
      's.id as sub_id',
      sql<
        string | null
      >`to_char(s.starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as('starts_at'),
      sql<string | null>`to_char(s.ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as(
        'ends_at',
      ),
      's.price_paise',
      's.paid_paise',
    ])
    .where('u.id', '=', userId)
    .executeTakeFirst();
  if (!row) throw AppError.notFound('Account not found.');
  return {
    audience: row.role as Audience,
    planId: row.plan_id,
    planName: row.plan_name,
    isFree: row.sub_id === null,
    entitlements: (row.entitlements ?? {}) as Entitlements,
    subscription: row.sub_id
      ? {
          id: row.sub_id,
          startsAt: row.starts_at!,
          endsAt: row.ends_at,
          pricePaise: String(row.price_paise),
          paidPaise: String(row.paid_paise),
        }
      : null,
  };
}

const monthStart = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const nextMonthStart = (now = new Date()) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

const n = (row: { n: string | number | bigint } | undefined) => Number(row?.n ?? 0);

/**
 * Module 17: a user's paid court data calls this month for these endpoints (charged, or still in
 * flight). Cache / storage hits and calls that were not charged never count.
 */
const courtCalls =
  (...endpoints: string[]) =>
  async (ex: Executor, u: string) =>
    n(
      await ex
        .selectFrom('court_api_calls')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('user_id', '=', u)
        .where('trigger', '=', 'user')
        .where('served_from', '=', 'provider')
        .where('endpoint', 'in', endpoints)
        .where('reserved_paise', '>', '0')
        .where((eb) => eb.or([eb('charged', '=', true), eb('http_status', 'is', null)]))
        .where('created_at', '>=', monthStart())
        .executeTakeFirst(),
    );

/** What a user has used of each counted feature (storage in bytes). One place per feature. */
const COUNTERS: Record<
  Exclude<Feature, 'creditsIncluded'>,
  (ex: Executor, u: string) => Promise<number>
> = {
  // Requests the client sent (not the ones made when an advocate accepted an open request).
  consultationRequestsPerMonth: async (ex, u) =>
    n(
      await ex
        .selectFrom('consultation_requests as cr')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('cr.client_id', '=', u)
        .where('cr.created_at', '>=', monthStart())
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('open_request_advocates as ora')
                .select('ora.request_id')
                .whereRef('ora.consultation_id', '=', 'cr.id'),
            ),
          ),
        )
        .executeTakeFirst(),
    ),
  openRequestsPerMonth: async (ex, u) =>
    n(
      await ex
        .selectFrom('open_requests')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('client_id', '=', u)
        .where('created_at', '>=', monthStart())
        .executeTakeFirst(),
    ),
  storageMb: async (ex, u) => {
    const row = await ex
      .selectFrom('storage_usage')
      .select('bytes_used')
      .where('user_id', '=', u)
      .executeTakeFirst();
    return Number(row?.bytes_used ?? 0);
  },
  activeCasesMax: async (ex, u) =>
    n(
      await ex
        .selectFrom('cases')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('advocate_id', '=', u)
        .where('deleted_at', 'is', null)
        .where('disposed', '=', false)
        .executeTakeFirst(),
    ),
  // Deleted listings still count: deleting and posting again is not a way round the limit.
  jobPostsPerMonth: async (ex, u) =>
    n(
      await ex
        .selectFrom('jobs')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('posted_by', '=', u)
        .where('created_at', '>=', monthStart())
        .executeTakeFirst(),
    ),
  // Module 18d: video posts, deleted / removed ones included.
  videoPostsPerMonth: async (ex, u) =>
    n(
      await ex
        .selectFrom('posts')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('author_id', '=', u)
        .where('is_video', '=', true)
        .where('created_at', '>=', monthStart())
        .executeTakeFirst(),
    ),
  linkedCourtCasesMax: async (ex, u) =>
    n(
      await ex
        .selectFrom('cnr_watches')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('advocate_id', '=', u)
        .where('status', '=', 'active')
        .executeTakeFirst(),
    ),
  courtRefreshesPerMonth: courtCalls('case.refresh'),
  courtOrderDownloadsPerMonth: courtCalls('order.pdf', 'order.md'),
  actSectionLookupsPerMonth: courtCalls(
    'case.provisions',
    'acts.section',
    'acts.sectionsBatch',
    'acts.equivalents',
    'acts.resolve',
    'acts.search',
  ),
  orderAiSummariesPerMonth: courtCalls('order.ai'),
  firPdfDownloadsPerMonth: courtCalls('fir.pdf'),
  courtCaseSearchesPerMonth: courtCalls('search.v2'),
  proxyRequestsPerMonth: async (ex, u) =>
    n(
      await ex
        .selectFrom('proxy_requests')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('requested_by', '=', u)
        .where('created_at', '>=', monthStart())
        .executeTakeFirst(),
    ),
};

export interface FeatureUsage {
  feature: Feature;
  label: string;
  limit: number | null;
  used: number;
  resetsAt: string | null;
}

const resetsAtFor = (f: Feature) =>
  ENTITLEMENT_CATALOG[f].kind === 'monthly' ? nextMonthStart().toISOString() : null;

const shown = (f: Feature, used: number) =>
  ENTITLEMENT_CATALOG[f].unit === 'mb' ? Math.ceil(used / MB) : used;

async function usageOf(ex: Executor, userId: string, f: Feature): Promise<number> {
  if (f === 'creditsIncluded') return 0;
  return COUNTERS[f](ex, userId);
}

/** Every feature of the user's audience: limit, used, resetsAt (GET /v1/plans/me). */
export async function usageFor(ex: Executor, plan: CurrentPlan, userId: string) {
  const out: FeatureUsage[] = [];
  for (const f of featuresFor(plan.audience)) {
    const limit = limitOf(plan.entitlements, f);
    out.push({
      feature: f,
      label: ENTITLEMENT_CATALOG[f].label,
      limit,
      used: shown(f, await usageOf(ex, userId, f)),
      resetsAt: resetsAtFor(f),
    });
  }
  return out;
}

export const planLimitReached = (u: FeatureUsage, plan: CurrentPlan) =>
  new AppError(
    402,
    'PLAN_LIMIT_REACHED',
    `You've reached your plan's limit for ${u.label.toLowerCase()} (${u.limit}). ` +
      'Upgrade your plan to do more.',
    {
      details: {
        feature: u.feature,
        limit: u.limit,
        used: u.used,
        resetsAt: u.resetsAt,
        plan: { id: plan.planId, name: plan.planName },
        upgrade: { plansPath: '/v1/plans' },
      },
    },
  );

/**
 * Throws 402 PLAN_LIMIT_REACHED when one more `amount` (1, or bytes for storageMb) would go over the
 * user's limit. Call inside the action's transaction, after its own locks. null limit = unlimited.
 */
export async function assertEntitlement(
  ex: Executor,
  userId: string,
  feature: Exclude<Feature, 'creditsIncluded'>,
  amount = 1,
): Promise<void> {
  const plan = await currentPlan(ex, userId);
  if (!featuresFor(plan.audience).includes(feature)) return;
  const limit = limitOf(plan.entitlements, feature);
  if (limit === null) return;
  const used = await COUNTERS[feature](ex, userId);
  const max = ENTITLEMENT_CATALOG[feature].unit === 'mb' ? limit * MB : limit;
  if (used + amount <= max) return;
  throw planLimitReached(
    {
      feature,
      label: ENTITLEMENT_CATALOG[feature].label,
      limit,
      used: shown(feature, used),
      resetsAt: resetsAtFor(feature),
    },
    plan,
  );
}

/** Shortcut outside a transaction. */
export const checkEntitlement = (
  userId: string,
  feature: Exclude<Feature, 'creditsIncluded'>,
  amount = 1,
) => assertEntitlement(db, userId, feature, amount);

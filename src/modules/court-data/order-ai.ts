import { Router, type Request, type Response } from 'express';
import { courtFlags } from './flags.js';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendResource } from '../../lib/http.js';
import { logger } from '../../lib/logger.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { checkEntitlement } from '../billing/entitlements.js';
import { notify } from '../notifications/notify.js';
import { orderForAdvocate } from './orders.js';
import { CourtProviderError, courtProvider, providerEnabled } from './provider/gate.js';
import { paths } from './provider/endpoints.js';

/**
 * Module 17-8: AI summary of a court order (COURT_ORDER_AI=on; off by default). The order-ai call
 * takes 10 s – 3 min the first time, so a tap queues it: a job calls it (client timeout 130 s); a
 * 524 / timeout / aiAnalysis null is not charged → try again after 60 s. Once ready it is stored
 * for every linked advocate (paid once) and the waiting advocates get a push. Always shown with
 * the label below. Counts to orderAiSummariesPerMonth only when it costs money.
 */
export const AI_LABEL = 'AI summary — may contain mistakes, read the order';
export const aiTiming = { retryAfterMs: 60_000, maxAttempts: 8, perTick: 3 };

const aiOff = () =>
  new AppError(422, 'COURT_DATA_NOT_ENABLED', 'AI summaries are not available right now.');

const str = (v: unknown, max = 5000): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
const strings = (v: unknown, max = 20): string[] =>
  (Array.isArray(v) ? v : [])
    .map((x) => str(x, 1000))
    .filter((x): x is string => x !== null)
    .slice(0, max);
const at = (o: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (cur, k) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined),
    o,
  );

/** The parts of aiAnalysis the app shows (Part B quick reference). */
export function summaryOf(a: unknown) {
  const ids = at(a, 'foundational_metadata', 'core_case_identifiers');
  const proc = at(a, 'foundational_metadata', 'procedural_details_from_order');
  const impact = at(
    a,
    'intelligent_insights_analytics',
    'order_significance_and_impact_assessment',
  );
  const legal = at(a, 'deep_legal_substance_context', 'core_legal_content_analysis');
  return {
    executiveSummary: str(at(impact, 'ai_generated_executive_summary')),
    plainSummary: str(at(impact, 'plain_language_summary_for_litigants_outcome_focused')),
    orderNature: str(at(proc, 'order_nature'), 200),
    outcome: str(at(proc, 'disposition_outcome_if_disposed'), 200),
    orderDate: str(at(ids, 'order_date'), 10),
    judges: strings(at(ids, 'judge_names')),
    directions: strings(at(proc, 'specific_directions_given_by_court')),
    nextHearingDate: str(at(ids, 'next_hearing_date_specified'), 10),
    statutes: (Array.isArray(at(legal, 'statutes_cited_and_applied'))
      ? (at(legal, 'statutes_cited_and_applied') as unknown[])
      : []
    )
      .slice(0, 30)
      .map((s) => ({
        act: str(at(s, 'act_name'), 300),
        section: str(at(s, 'section_article_rule'), 100),
      })),
  };
}

async function view(orderId: string) {
  const r = await db
    .selectFrom('court_order_ai')
    .selectAll()
    .where('order_id', '=', orderId)
    .executeTakeFirst();
  if (!r)
    return { orderId, status: 'none' as const, label: AI_LABEL, summary: null, readyAt: null };
  return {
    orderId,
    status: r.status as 'pending' | 'ready' | 'failed',
    label: AI_LABEL,
    summary: r.status === 'ready' ? summaryOf(r.analysis) : null,
    readyAt: r.ready_at ? new Date(r.ready_at).toISOString() : null,
  };
}

/** GET /v1/court/orders/:id/ai-summary */
export async function getSummary(userId: string, orderId: string) {
  await orderForAdvocate(userId, orderId);
  return view(orderId);
}

/** POST /v1/court/orders/:id/ai-summary: ready → 200; otherwise queued (202) and pushed later. */
export async function requestSummary(userId: string, orderId: string) {
  await orderForAdvocate(userId, orderId);
  if (!courtFlags.orderAi() || !providerEnabled()) throw aiOff();
  const cur = await view(orderId);
  if (cur.status === 'ready') return { status: 200, body: cur };
  if (cur.status !== 'pending') await checkEntitlement(userId, 'orderAiSummariesPerMonth');
  await db
    .insertInto('court_order_ai')
    .values({ order_id: orderId, requested_by: userId, waiting_users: [userId] })
    .onConflict((oc) =>
      oc.column('order_id').doUpdateSet((eb) => ({
        // A failed one may be asked again; the waiting list grows (one push each).
        status: sql<string>`case when ${eb.ref('court_order_ai.status')} = 'ready' then 'ready' else 'pending' end`,
        attempts: sql<number>`case when ${eb.ref('court_order_ai.status')} = 'failed' then 0 else ${eb.ref('court_order_ai.attempts')} end`,
        next_try_at: sql<Date>`case when ${eb.ref('court_order_ai.status')} = 'failed' then now() else ${eb.ref('court_order_ai.next_try_at')} end`,
        waiting_users: sql<
          string[]
        >`(select array_agg(distinct u) from unnest(${eb.ref('court_order_ai.waiting_users')} || ${sql`array[${userId}]::uuid[]`}) u)`,
        updated_at: new Date(),
      })),
    )
    .execute();
  return { status: 202, body: await view(orderId) };
}

/** The job: due pending summaries, ≤ perTick a run (each call may take up to 130 s). */
export async function processOrderAi(): Promise<{ tried: number; ready: number }> {
  if (!courtFlags.orderAi() || !providerEnabled()) return { tried: 0, ready: 0 };
  const due = await db
    .selectFrom('court_order_ai as a')
    .innerJoin('court_orders as o', 'o.id', 'a.order_id')
    .select([
      'a.order_id',
      'a.attempts',
      'a.requested_by',
      'a.waiting_users',
      'o.cnr',
      'o.filename',
    ])
    .where('a.status', '=', 'pending')
    .where('a.next_try_at', '<=', new Date())
    .orderBy('a.next_try_at')
    .limit(aiTiming.perTick)
    .execute();
  let ready = 0;
  for (const d of due) {
    const later = (error: string) =>
      db
        .updateTable('court_order_ai')
        .set({
          attempts: d.attempts + 1,
          error,
          status: d.attempts + 1 >= aiTiming.maxAttempts ? 'failed' : 'pending',
          next_try_at: new Date(Date.now() + aiTiming.retryAfterMs),
          updated_at: new Date(),
        })
        .where('order_id', '=', d.order_id)
        .execute();
    try {
      const analysis = await courtProvider.call<unknown>({
        endpoint: 'order.ai',
        path: paths.orderAi(d.cnr, d.filename),
        trigger: 'user',
        userId: d.requested_by,
        ref: `${d.cnr}/${d.filename}`,
        dedupeKey: `${d.cnr}:${d.filename}`,
        maxWaitMs: 60_000,
        // aiAnalysis null → not charged (Part B).
        charge: (r) => ({ charged: !!(r.data as { aiAnalysis?: unknown } | null)?.aiAnalysis }),
        store: async (r) => (r.data as { aiAnalysis?: unknown } | null)?.aiAnalysis ?? null,
      });
      if (!analysis) {
        await later('not ready (aiAnalysis null)');
        continue;
      }
      await db
        .updateTable('court_order_ai')
        .set({
          status: 'ready',
          analysis: JSON.stringify(analysis) as unknown as Json,
          attempts: d.attempts + 1,
          error: null,
          ready_at: new Date(),
          updated_at: new Date(),
        })
        .where('order_id', '=', d.order_id)
        .execute();
      ready += 1;
      const cases = await db
        .selectFrom('cnr_watches')
        .select(['advocate_id', 'case_id'])
        .where('cnr', '=', d.cnr)
        .where('status', '=', 'active')
        .where(
          'advocate_id',
          'in',
          d.waiting_users.length ? d.waiting_users : [d.requested_by ?? ''],
        )
        .execute();
      for (const c of cases) {
        await notify('court.order_ai_ready', {
          recipients: [c.advocate_id],
          data: { caseId: c.case_id, orderId: d.order_id },
          dedupeKey: `order-ai:${d.order_id}:${c.advocate_id}`,
        });
      }
    } catch (err) {
      const code =
        err instanceof CourtProviderError
          ? `provider ${err.status}`
          : err instanceof AppError
            ? err.code
            : 'error';
      // 524 / timeout / busy / budget: not charged, try again in 60 s.
      if (!(err instanceof CourtProviderError) && !(err instanceof AppError)) {
        logger.warn({ err }, 'order ai failed');
      }
      const hard = err instanceof CourtProviderError && (err.status === 404 || err.status === 400);
      if (hard) {
        await db
          .updateTable('court_order_ai')
          .set({ status: 'failed', error: code, attempts: d.attempts + 1, updated_at: new Date() })
          .where('order_id', '=', d.order_id)
          .execute();
      } else {
        await later(code);
      }
    }
  }
  return { tried: due.length, ready };
}

// --- Routes ---------------------------------------------------------------------------------------
const guard = [authenticate(), allow(['advocate'], { verified: true })];
export const orderParams = z.object({ id: z.string().uuid() }).strict();
/** Mounted at /v1/court/orders. */
export const orderAiRouter = Router();
orderAiRouter.get(
  '/:id/ai-summary',
  ...guard,
  validate({ params: orderParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    sendResource(res, await getSummary(requireAuth(req).userId, req.params.id));
  }),
);
orderAiRouter.post(
  '/:id/ai-summary',
  ...guard,
  validate({ params: orderParams }),
  asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
    const r = await requestSummary(requireAuth(req).userId, req.params.id);
    sendResource(res, r.body, r.status);
  }),
);

const nul = z.string().nullable();
export const aiSummaryResponse = z.object({
  orderId: z.string().uuid(),
  status: z
    .enum(['none', 'pending', 'ready', 'failed'])
    .describe('pending = being written (push when ready); failed = ask again later'),
  label: z.literal(AI_LABEL),
  summary: z
    .object({
      executiveSummary: nul,
      plainSummary: nul,
      orderNature: nul,
      outcome: nul,
      orderDate: nul,
      judges: z.array(z.string()),
      directions: z.array(z.string()),
      nextHearingDate: nul,
      statutes: z.array(z.object({ act: nul, section: nul })),
    })
    .nullable(),
  readyAt: nul,
});

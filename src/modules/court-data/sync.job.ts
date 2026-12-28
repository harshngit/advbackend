import { sql } from 'kysely';
import { env } from '../../config/env.js';
import { priceOf } from '../../config/court-data-prices.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { applyCourtChanges, lastCallId } from './court-data.service.js';
import { refundLater, type Trigger } from './provider/budget.js';
import { CourtProviderError, courtProvider, providerEnabled } from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { fetchCaseDetail } from './snapshots.js';

/**
 * Smart auto-sync (plans/17-court-data.md §4, add-on §5), run by the job runner:
 *  1. refreshes we already paid for (status 'pending') → poll the FREE bulk-refresh-status:
 *     COMPLETED (and newer than our copy) → Case Detail → hearings / diary / reminders / push;
 *     FAILED → refunded share given back; PENDING → wait (never paid again).
 *  2. CNRs that are due (next_sync_at) and still linked by someone → ONE bulk refresh (≤ 50).
 * Jobs use at most their share of the daily budget; when it is used up they stop until tomorrow.
 */
export const BATCH = 50;
/** A refresh takes 5–10 s at the provider; don't poll before this. */
const MIN_WAIT_MS = 8_000;

interface StatusResult {
  cnr: string;
  status: string;
  completedAt: string | null;
  failureReason: string | null;
  refunded: boolean;
}

/** Gives back one CNR's share of a refunded refresh (the provider refunded it). */
async function refundRefresh(callId: string | null) {
  if (!callId) return;
  const call = await db
    .selectFrom('court_api_calls')
    .select(['id', 'endpoint', 'day', 'trigger', 'price_paise', 'refunded_at'])
    .where('id', '=', callId)
    .executeTakeFirst();
  if (!call || Number(call.price_paise) <= 0) return;
  const share =
    call.endpoint === 'case.bulkRefresh'
      ? priceOf('case.bulkRefresh', env.COURT_DATA_PRICE_TIER, 1)
      : Number(call.price_paise);
  const paise = Math.min(share, Number(call.price_paise));
  await db
    .updateTable('court_api_calls')
    .set({
      price_paise: sql`greatest(0, price_paise - ${paise}::bigint)`,
      charged: sql`price_paise - ${paise}::bigint > 0`,
      refunded_at: new Date(),
    })
    .where('id', '=', call.id)
    .execute();
  await refundLater(String(call.day).slice(0, 10), paise, call.trigger as Trigger);
}

/** Step 1: poll our pending refreshes (free) and fetch the ones that completed. */
export async function processPendingRefreshes(): Promise<Record<string, number>> {
  const out = { polled: 0, completed: 0, fetched: 0, failed: 0, stillPending: 0, changed: 0 };
  const pending = await db
    .selectFrom('court_case_snapshots')
    .select(['cnr', 'fetched_at', 'refresh_call_id', 'refresh_trigger', 'refresh_user_id'])
    .where('refresh_status', '=', 'pending')
    .where('refresh_requested_at', '<', new Date(Date.now() - MIN_WAIT_MS))
    .orderBy('refresh_requested_at')
    .limit(BATCH)
    .execute();
  if (pending.length === 0) return out;
  const cnrs = pending.map((p) => p.cnr.trim());
  const results = await courtProvider.call<StatusResult[]>({
    endpoint: 'case.bulkRefreshStatus',
    path: paths.bulkRefreshStatus(),
    body: { cnrs },
    trigger: 'job',
    ref: `${cnrs.length} cnrs`,
    units: cnrs.length,
    store: async (r) =>
      (((r.data as { results?: StatusResult[] } | null)?.results ?? []) as StatusResult[]).filter(
        (x) => x && typeof x.cnr === 'string',
      ),
  });
  out.polled = cnrs.length;
  const byCnr = new Map(results.map((r) => [r.cnr.toUpperCase(), r]));
  for (const p of pending) {
    const cnr = p.cnr.trim();
    const r = byCnr.get(cnr);
    const set = async (status: 'none' | 'completed' | 'failed', extra: object = {}) =>
      db
        .updateTable('court_case_snapshots')
        .set({ refresh_status: status, updated_at: new Date(), ...extra })
        .where('cnr', '=', cnr)
        .execute();
    if (!r || r.status === 'PENDING') {
      out.stillPending += 1;
      continue;
    }
    if (r.status === 'FAILED') {
      out.failed += 1;
      if (r.refunded) await refundRefresh(p.refresh_call_id);
      await set('failed', {
        sync_failures: sql`sync_failures + 1`,
        next_sync_at: new Date(Date.now() + 86_400_000),
      });
      continue;
    }
    if (r.status !== 'COMPLETED') {
      await set('none', { next_sync_at: new Date(Date.now() + 86_400_000) });
      continue;
    }
    out.completed += 1;
    // Our copy is already newer than the provider's refresh: nothing new to pay for.
    if (r.completedAt && Date.parse(r.completedAt) <= new Date(p.fetched_at).getTime()) {
      await set('completed');
      continue;
    }
    try {
      const trigger: Trigger = p.refresh_trigger === 'user' ? 'user' : 'job';
      const f = await fetchCaseDetail({
        cnr,
        trigger,
        userId: trigger === 'user' ? p.refresh_user_id : null,
        freshHours: null,
      });
      out.fetched += 1;
      await set('completed');
      if (f.changed) {
        out.changed += 1;
        await applyCourtChanges(cnr, f.snapshot.data, f.previous);
      }
    } catch (err) {
      if (err instanceof AppError && err.code === 'COURT_DATA_BUDGET_REACHED') throw err;
      logger.warn({ err, cnr }, 'court sync: case detail failed');
      await set('failed', { sync_failures: sql`sync_failures + 1` });
    }
  }
  return out;
}

/** Step 2: due CNRs (still linked, not pending) → one bulk refresh (or a single refresh). */
export async function requestDueRefreshes(): Promise<Record<string, number>> {
  const due = await db
    .selectFrom('court_case_snapshots as s')
    .select('s.cnr')
    .where('s.next_sync_at', '<=', new Date())
    .where('s.refresh_status', '!=', 'pending')
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('cnr_watches as w')
          .select('w.id')
          .whereRef('w.cnr', '=', 's.cnr')
          .where('w.status', '=', 'active'),
      ),
    )
    .orderBy('s.next_sync_at')
    .limit(BATCH)
    .execute();
  const cnrs = due.map((d) => d.cnr.trim());
  if (cnrs.length === 0) return { requested: 0 };
  const single = cnrs.length === 1;
  const ref = single ? cnrs[0]! : `bulk:${cnrs.length}`;
  await courtProvider.call<null>({
    endpoint: single ? 'case.refresh' : 'case.bulkRefresh',
    path: single ? paths.caseRefresh(cnrs[0]!) : paths.bulkRefresh(),
    body: single ? undefined : { cnrs },
    trigger: 'job',
    ref,
    units: cnrs.length,
    store: async () => null,
  });
  const callId = await lastCallId(single ? 'case.refresh' : 'case.bulkRefresh', ref);
  await db
    .updateTable('court_case_snapshots')
    .set({
      refresh_status: 'pending',
      refresh_requested_at: new Date(),
      refresh_call_id: callId,
      refresh_trigger: 'job',
      refresh_user_id: null,
      updated_at: new Date(),
    })
    .where('cnr', 'in', cnrs)
    .execute();
  return { requested: cnrs.length };
}

/** The job: both steps. Budget reached → stop quietly (resumes the next India day). */
export async function runCourtAutoSync(): Promise<Record<string, unknown>> {
  if (!providerEnabled()) return { skipped: 'COURT_DATA_PROVIDER=none' };
  const report: Record<string, unknown> = {};
  try {
    report.pending = await processPendingRefreshes();
    report.due = await requestDueRefreshes();
  } catch (err) {
    if (err instanceof AppError && err.code === 'COURT_DATA_BUDGET_REACHED') {
      return { ...report, paused: 'budget reached (job share); resumes tomorrow' };
    }
    if (err instanceof AppError && err.code === 'COURT_DATA_BUSY') {
      return { ...report, paused: 'rate limiter busy' };
    }
    if (err instanceof CourtProviderError) {
      return { ...report, providerError: err.status };
    }
    throw err;
  }
  return report;
}

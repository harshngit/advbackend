import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { todayIst } from '../../lib/istDate.js';
import { logger } from '../../lib/logger.js';
import type { Executor } from '../auth/auth.repo.js';
import { assertEntitlement, checkEntitlement } from '../billing/entitlements.js';
import { findOwnLiveCase } from '../cases/case-access.js';
import { caseNotFound } from '../cases/cases.errors.js';
import * as casesRepo from '../cases/cases.repo.js';
import { caseHooks } from '../cases/cases.hooks.js';
import { createCase } from '../cases/cases.service.js';
import { addHearing } from '../cases/hearings.service.js';
import { notify } from '../notifications/notify.js';
import { type CourtCandidate, matchCourt, saveEstablishment } from './match.js';
import {
  courtProvider,
  CourtProviderError,
  providerEnabled,
  providerFailed,
} from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { courtSettings } from './settings.js';
import { COURT_SOURCE_LABEL, type CourtData, caseTypeFrom } from './snapshot.js';
import {
  cnrNotFound,
  fetchCaseDetail,
  getSnapshot,
  rescheduleSync,
  type SnapshotRow,
} from './snapshots.js';

/**
 * Module 17-1: link a Module 6 case to court data by CNR (plans/17-court-data.md §4).
 * Never overwrites what the advocate typed: court data is shown apart ("From court"), and only
 * EMPTY case fields are filled. One snapshot per CNR is shared by every linked advocate.
 */
export interface Caller {
  userId: string;
  ip: string | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const matchNeeded = (candidates: CourtCandidate[]) =>
  AppError.conflict(
    'COURT_MATCH_NEEDED',
    "We couldn't tell which court this case is in. Pick the court from the list.",
    { candidates },
  );

export const linkExists = () =>
  AppError.conflict('COURT_LINK_EXISTS', 'This case is already linked to court data.');

const cnrMismatch = () =>
  AppError.conflict(
    'COURT_LINK_EXISTS',
    'This case already has a different CNR. Change the CNR on the case first.',
  );

/** The "From court" block the app shows (shared snapshot + when it was synced). */
export async function courtDataView(snap: SnapshotRow) {
  const s = await courtSettings();
  const cooldownMs = s.refreshCooldownHours * 3_600_000;
  const nextRefreshAt =
    snap.manualRefreshAt && Date.now() - snap.manualRefreshAt.getTime() < cooldownMs
      ? new Date(snap.manualRefreshAt.getTime() + cooldownMs).toISOString()
      : null;
  return {
    cnr: snap.cnr,
    source: COURT_SOURCE_LABEL,
    lastSyncedAt: snap.fetchedAt.toISOString(),
    nextSyncAt: iso(snap.nextSyncAt),
    refreshStatus: snap.refreshStatus as 'none' | 'pending' | 'completed' | 'failed',
    nextRefreshAt,
    fromCourt: snap.data,
  };
}
export type CourtDataView = Awaited<ReturnType<typeof courtDataView>>;

async function courtSummary(ex: Executor, courtId: string | null) {
  if (!courtId) return null;
  const c = await ex
    .selectFrom('courts')
    .select(['id', 'name', 'district', 'state'])
    .where('id', '=', courtId)
    .executeTakeFirst();
  return c ?? null;
}

async function assertActiveCourt(ex: Executor, courtId: string) {
  const c = await ex
    .selectFrom('courts')
    .select('id')
    .where('id', '=', courtId)
    .where('is_active', '=', true)
    .executeTakeFirst();
  if (!c) {
    throw AppError.validation([
      { location: 'body', path: 'courtId', message: 'Pick a court from the list.', code: 'custom' },
    ]);
  }
}

/** Snapshot for a tap: fresh one from the DB, else one paid call; provider off → saved data or 422. */
async function snapshotForTap(caller: Caller, cnr: string): Promise<SnapshotRow> {
  if (!providerEnabled()) {
    const saved = await getSnapshot(db, cnr);
    if (saved) return saved;
    throw new AppError(422, 'COURT_DATA_NOT_ENABLED', 'Court data is not available right now.');
  }
  return (await fetchCaseDetail({ cnr, trigger: 'user', userId: caller.userId })).snapshot;
}

/** The court for a link: the advocate's pick (saved for the next case), else the matcher. */
async function resolveCourt(
  ex: Executor,
  data: CourtData,
  courtId: string | undefined,
): Promise<string> {
  if (courtId) {
    await assertActiveCourt(ex, courtId);
    await saveEstablishment(ex, data, courtId, 'advocate');
    return courtId;
  }
  const m = await matchCourt(ex, data);
  if (m.status === 'needed') throw matchNeeded(m.candidates);
  return m.courtId;
}

/** POST /v1/court-cases/lookup: preview + court match, before linking. */
export async function lookup(caller: Caller, cnr: string) {
  const existing = await db
    .selectFrom('cases')
    .select('id')
    .where('advocate_id', '=', caller.userId)
    .where('cnr', '=', cnr)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  const linked = existing
    ? await db
        .selectFrom('cnr_watches')
        .select('id')
        .where('case_id', '=', existing.id)
        .where('status', '=', 'active')
        .executeTakeFirst()
    : undefined;
  // No paid lookups for someone who could not link anyway.
  if (!linked) await checkEntitlement(caller.userId, 'linkedCourtCasesMax');
  const snap = await snapshotForTap(caller, cnr);
  const m = await matchCourt(db, snap.data);
  return {
    ...(await courtDataView(snap)),
    court:
      m.status === 'matched'
        ? { status: 'matched' as const, court: await courtSummary(db, m.courtId), candidates: [] }
        : { status: 'needed' as const, court: null, candidates: m.candidates },
    existingCaseId: existing?.id ?? null,
    linked: !!linked,
  };
}

/** Upserts the advocate's watch row (UNIQUE advocate + cnr) for this case. */
async function upsertWatch(
  trx: Executor,
  advocateId: string,
  caseId: string,
  cnr: string,
  courtId: string | null,
) {
  await trx
    .insertInto('cnr_watches')
    .values({ advocate_id: advocateId, cnr, case_id: caseId, court_id: courtId, status: 'active' })
    .onConflict((oc) =>
      oc.columns(['advocate_id', 'cnr']).doUpdateSet({
        case_id: caseId,
        court_id: courtId,
        status: 'active',
        linked_at: new Date(),
        unlinked_at: null,
        updated_at: new Date(),
      }),
    )
    .execute();
}

const line = (v: string | null | undefined, max: number) => (v ? v.slice(0, max) : null);

/** POST /v1/court-cases/link: a NEW Module 6 case from court data, linked. */
export async function linkNewCase(
  caller: Caller,
  input: { cnr: string; courtId?: string; sharedWithClient?: boolean },
) {
  const snap = await snapshotForTap(caller, input.cnr);
  const d = snap.data;
  const caseId = await db.transaction().execute(async (trx) => {
    await assertEntitlement(trx, caller.userId, 'linkedCourtCasesMax');
    const courtId = await resolveCourt(trx, d, input.courtId);
    const id = await createCase(trx, caller, {
      title: d.title,
      type: caseTypeFrom(d),
      caseNo: line(d.registrationNumber ?? d.filingNumber, 100) ?? undefined,
      cnr: input.cnr,
      courtId,
      judge: line(d.judges[0], 120) ?? undefined,
      act: line(d.actsAndSections, 200) ?? undefined,
      stage: line(d.stage, 100) ?? undefined,
      opponent: line(d.respondents[0], 200) ?? undefined,
      filedOn: d.filingDate ?? undefined,
      ...(input.sharedWithClient !== undefined && { sharedWithClient: input.sharedWithClient }),
    });
    await upsertWatch(trx, caller.userId, id, input.cnr, courtId);
    await syncCourtHearing(trx, caller.userId, id, d);
    return id;
  });
  await rescheduleSync(db, input.cnr);
  return { caseId, ...(await courtDataView((await getSnapshot(db, input.cnr))!)) };
}

/** POST /v1/cases/:id/court-link: link an existing own case; fills only its empty fields. */
export async function attachToCase(
  caller: Caller,
  caseId: string,
  input: { cnr: string; courtId?: string },
) {
  const own = await findOwnLiveCase(db, caller.userId, caseId);
  if (!own) throw caseNotFound();
  if (own.cnr && own.cnr !== input.cnr) throw cnrMismatch();
  const already = await db
    .selectFrom('cnr_watches')
    .select('id')
    .where('case_id', '=', caseId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (already) throw linkExists();

  const snap = await snapshotForTap(caller, input.cnr);
  const d = snap.data;
  await db.transaction().execute(async (trx) => {
    const c = await findOwnLiveCase(trx, caller.userId, caseId, { forUpdate: true });
    if (!c) throw caseNotFound();
    const again = await trx
      .selectFrom('cnr_watches')
      .select('id')
      .where('case_id', '=', caseId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (again) throw linkExists();
    if (c.cnr !== input.cnr && (await casesRepo.cnrTaken(trx, caller.userId, input.cnr, caseId))) {
      throw AppError.conflict('CASE_CNR_EXISTS', 'You already have a case with this CNR.');
    }
    await assertEntitlement(trx, caller.userId, 'linkedCourtCasesMax');
    // The advocate's court stays; the matcher runs only when the case has none.
    const courtId = c.court_id ?? (await resolveCourt(trx, d, input.courtId));
    // Only EMPTY fields are filled; the advocate's own values are never touched.
    const fill: casesRepo.CaseUpdate = {};
    if (!c.cnr) fill.cnr = input.cnr;
    if (!c.court_id) fill.court_id = courtId;
    if (!c.case_no && (d.registrationNumber ?? d.filingNumber)) {
      fill.case_no = line(d.registrationNumber ?? d.filingNumber, 100);
    }
    if (!c.judge && d.judges[0]) fill.judge = line(d.judges[0], 120);
    if (!c.opponent && d.respondents[0]) fill.opponent = line(d.respondents[0], 200);
    if (!c.filed_on && d.filingDate) fill.filed_on = d.filingDate;
    if (!c.act && d.actsAndSections) fill.act = line(d.actsAndSections, 200);
    if (!c.stage && d.stage) fill.stage = line(d.stage, 100);
    if (Object.keys(fill).length > 0) await casesRepo.updateCase(trx, caseId, fill);
    await upsertWatch(trx, caller.userId, caseId, input.cnr, courtId);
    await syncCourtHearing(trx, caller.userId, caseId, d);
  });
  await rescheduleSync(db, input.cnr);
  return { caseId, ...(await courtDataView((await getSnapshot(db, input.cnr))!)) };
}

async function activeWatch(ex: Executor, advocateId: string, caseId: string) {
  return ex
    .selectFrom('cnr_watches')
    .select(['id', 'cnr'])
    .where('case_id', '=', caseId)
    .where('advocate_id', '=', advocateId)
    .where('status', '=', 'active')
    .executeTakeFirst();
}

const notLinked = () => AppError.notFound('This case is not linked to court data.');

/** DELETE /v1/cases/:id/court-link: the case, its notes and hearings stay. */
export async function unlink(caller: Caller, caseId: string): Promise<void> {
  if (!(await findOwnLiveCase(db, caller.userId, caseId))) throw caseNotFound();
  const w = await activeWatch(db, caller.userId, caseId);
  if (!w) throw notLinked();
  await db
    .updateTable('cnr_watches')
    .set({ status: 'unlinked', unlinked_at: new Date(), updated_at: new Date() })
    .where('id', '=', w.id)
    .execute();
  await rescheduleSync(db, w.cnr.trim());
}

/** GET /v1/cases/:id/court-data (cached data is always served, even with the provider off). */
export async function getCourtData(caller: Caller, caseId: string) {
  if (!(await findOwnLiveCase(db, caller.userId, caseId))) throw caseNotFound();
  const w = await activeWatch(db, caller.userId, caseId);
  if (!w) throw notLinked();
  const snap = await getSnapshot(db, w.cnr.trim());
  if (!snap) throw notLinked();
  return courtDataView(snap);
}

/**
 * POST /v1/cases/:id/court-data/refresh ("Refresh now"): at most once per CNR per cooldown, shared
 * by everyone. Inside the cooldown (or while a refresh is pending) → no call, the snapshot +
 * lastSyncedAt. Otherwise one paid refresh (counts to courtRefreshesPerMonth); the new Case
 * Detail is fetched by the follow-up job once the provider says COMPLETED (free status poll).
 */
export async function refreshNow(caller: Caller, caseId: string) {
  if (!(await findOwnLiveCase(db, caller.userId, caseId))) throw caseNotFound();
  const w = await activeWatch(db, caller.userId, caseId);
  if (!w) throw notLinked();
  const cnr = w.cnr.trim();
  const snap = await getSnapshot(db, cnr);
  if (!snap) throw notLinked();
  if (!providerEnabled())
    return { refresh: 'unavailable' as const, ...(await courtDataView(snap)) };
  if (snap.refreshStatus === 'pending')
    return { refresh: 'pending' as const, ...(await courtDataView(snap)) };

  const s = await courtSettings();
  // Claim the shared cooldown atomically (parallel taps: one wins).
  const claimed = await db
    .updateTable('court_case_snapshots')
    .set({ manual_refresh_at: new Date() })
    .where('cnr', '=', cnr)
    .where((eb) =>
      eb.or([
        eb('manual_refresh_at', 'is', null),
        eb(
          'manual_refresh_at',
          '<',
          sql<Date>`now() - make_interval(hours => ${s.refreshCooldownHours})`,
        ),
      ]),
    )
    .where('refresh_status', '!=', 'pending')
    .returning('cnr')
    .executeTakeFirst();
  if (!claimed) {
    return {
      refresh: 'cooldown' as const,
      ...(await courtDataView((await getSnapshot(db, cnr))!)),
    };
  }
  try {
    const callId = await courtProvider.call<string | null>({
      endpoint: 'case.refresh',
      path: paths.caseRefresh(cnr),
      trigger: 'user',
      userId: caller.userId,
      ref: cnr,
      entitlement: 'courtRefreshesPerMonth',
      store: async () => lastCallId('case.refresh', cnr),
    });
    await db
      .updateTable('court_case_snapshots')
      .set({
        refresh_status: 'pending',
        refresh_requested_at: new Date(),
        refresh_call_id: callId,
        refresh_trigger: 'user',
        refresh_user_id: caller.userId,
        updated_at: new Date(),
      })
      .where('cnr', '=', cnr)
      .execute();
  } catch (err) {
    // Nothing was refreshed: give the cooldown back.
    await db
      .updateTable('court_case_snapshots')
      .set({ manual_refresh_at: snap.manualRefreshAt })
      .where('cnr', '=', cnr)
      .execute();
    if (err instanceof CourtProviderError && err.status === 404) throw cnrNotFound();
    if (err instanceof CourtProviderError) throw providerFailed();
    throw err;
  }
  return { refresh: 'queued' as const, ...(await courtDataView((await getSnapshot(db, cnr))!)) };
}

/** The newest log row of this endpoint + ref (the call just made). */
export async function lastCallId(endpoint: string, ref: string): Promise<string | null> {
  const r = await db
    .selectFrom('court_api_calls')
    .select('id')
    .where('endpoint', '=', endpoint)
    .where('ref', '=', ref)
    .where('served_from', '=', 'provider')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return r?.id ?? null;
}

/**
 * The court's next date → a Module 6 hearing (source 'court'), with its diary entry and reminders
 * (existing hooks). A hearing the advocate already has on that date is kept and nothing is added;
 * an older court-made future date that the court moved is removed (only if nobody wrote an outcome).
 */
export async function syncCourtHearing(
  trx: Executor,
  advocateId: string,
  caseId: string,
  d: CourtData,
): Promise<'added' | 'none'> {
  const date = d.nextHearingDate;
  const today = todayIst();
  const c = await findOwnLiveCase(trx, advocateId, caseId, { forUpdate: true });
  if (!c || c.disposed) return 'none';
  const moved = await trx
    .selectFrom('hearings')
    .selectAll()
    .where('case_id', '=', caseId)
    .where('source', '=', 'court')
    .where('date', '>', today)
    .where('outcome', 'is', null)
    .where((eb) => (date ? eb('date', '!=', date) : eb.lit(true)))
    .execute();
  for (const h of moved) {
    await casesRepo.deleteHearing(trx, h.id);
    await casesRepo.recomputeNextHearing(trx, caseId);
    await caseHooks.onHearingChanged(trx, {
      hearingId: h.id,
      caseId,
      advocateId,
      change: 'deleted',
    });
  }
  if (!date || date < today) return 'none';
  if (await casesRepo.hearingOnDate(trx, caseId, date)) return 'none';
  await addHearing(
    trx,
    advocateId,
    caseId,
    { date, purpose: d.stage ?? undefined },
    { source: 'court', courtKey: `next:${date}` },
  );
  return 'added';
}

/**
 * After a sync fetched NEW data for a CNR: every linked advocate gets the court hearing and one
 * generic push (no party names on the lock screen). Errors per case are logged, never thrown.
 */
export async function applyCourtChanges(cnr: string, d: CourtData, previous: CourtData | null) {
  const watches = await db
    .selectFrom('cnr_watches')
    .select(['advocate_id', 'case_id'])
    .where('cnr', '=', cnr)
    .where('status', '=', 'active')
    .where('case_id', 'is not', null)
    .execute();
  let hearingsAdded = 0;
  for (const w of watches) {
    try {
      const r = await db
        .transaction()
        .execute((trx) => syncCourtHearing(trx, w.advocate_id, w.case_id!, d));
      if (r === 'added') hearingsAdded += 1;
      const nextChanged = previous?.nextHearingDate !== d.nextHearingDate;
      const newOrders = d.orders.length > (previous?.orders.length ?? 0);
      if (previous && (nextChanged || newOrders || previous.caseStatus !== d.caseStatus)) {
        await notify('cnr.updated', {
          recipients: [w.advocate_id],
          data: { caseId: w.case_id },
          dedupeKey: `cnr:${cnr}:${d.nextHearingDate ?? ''}:${d.orders.length}:${d.caseStatus ?? ''}`,
        });
      }
    } catch (err) {
      logger.warn({ err, cnr }, 'court changes: case update failed');
    }
  }
  return { linkedCases: watches.length, hearingsAdded };
}

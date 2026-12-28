import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { addCalendarDays, todayIst } from '../../lib/istDate.js';
import type { Executor } from '../auth/auth.repo.js';
import type { Trigger } from './provider/budget.js';
import { CourtProviderError, courtProvider, providerFailed } from './provider/gate.js';
import { paths } from './provider/endpoints.js';
import { courtSettings, type CourtSettings } from './settings.js';
import { type CourtData, dataHash, isDisposed, normaliseCaseDetail } from './snapshot.js';
import { AppError } from '../../lib/errors.js';
import { markOrderLinks, syncOrders } from './orders.js';

/** ONE snapshot per CNR, shared by every advocate who linked it (plans/17-court-data.md §3). */
export interface SnapshotRow {
  cnr: string;
  data: CourtData;
  dataHash: string;
  fetchedAt: Date;
  providerUpdatedAt: Date | null;
  refreshStatus: string;
  refreshRequestedAt: Date | null;
  manualRefreshAt: Date | null;
  nextSyncAt: Date | null;
  disposedAt: Date | null;
}

function toRow(r: {
  cnr: string;
  data: unknown;
  data_hash: string;
  fetched_at: Date;
  provider_updated_at: Date | null;
  refresh_status: string;
  refresh_requested_at: Date | null;
  manual_refresh_at: Date | null;
  next_sync_at: Date | null;
  disposed_at: Date | null;
}): SnapshotRow {
  return {
    cnr: r.cnr,
    data: r.data as CourtData,
    dataHash: r.data_hash,
    fetchedAt: new Date(r.fetched_at),
    providerUpdatedAt: r.provider_updated_at ? new Date(r.provider_updated_at) : null,
    refreshStatus: r.refresh_status,
    refreshRequestedAt: r.refresh_requested_at ? new Date(r.refresh_requested_at) : null,
    manualRefreshAt: r.manual_refresh_at ? new Date(r.manual_refresh_at) : null,
    nextSyncAt: r.next_sync_at ? new Date(r.next_sync_at) : null,
    disposedAt: r.disposed_at ? new Date(r.disposed_at) : null,
  };
}

const COLS = [
  'cnr',
  'data',
  'data_hash',
  'fetched_at',
  'provider_updated_at',
  'refresh_status',
  'refresh_requested_at',
  'manual_refresh_at',
  'next_sync_at',
  'disposed_at',
] as const;

export async function getSnapshot(ex: Executor, cnr: string): Promise<SnapshotRow | null> {
  const r = await ex
    .selectFrom('court_case_snapshots')
    .select(COLS)
    .where('cnr', '=', cnr)
    .executeTakeFirst();
  return r ? toRow(r) : null;
}

/** Any advocate still linked to this CNR (unlinked CNRs are never synced). */
export async function hasActiveLinks(ex: Executor, cnr: string): Promise<boolean> {
  const r = await ex
    .selectFrom('cnr_watches')
    .select('id')
    .where('cnr', '=', cnr)
    .where('status', '=', 'active')
    .executeTakeFirst();
  return r !== undefined;
}

/**
 * When to sync a CNR next (smart auto-sync): next hearing today / tomorrow → daily; within 7 days →
 * every 2 days; otherwise weekly; disposed → monthly for 3 months, then never. Pure.
 */
export function nextSyncAt(
  data: CourtData,
  disposedAt: Date | null,
  s: CourtSettings,
  now = new Date(),
): Date | null {
  const today = todayIst(now.getTime());
  const plusDays = (days: number) => new Date(now.getTime() + days * 86_400_000);
  if (isDisposed(data)) {
    const since = disposedAt ?? now;
    const stopAt = new Date(since);
    stopAt.setUTCMonth(stopAt.getUTCMonth() + s.disposedSyncMonths);
    const next = plusDays(s.syncDisposedDays);
    return next > stopAt ? null : next;
  }
  const hearing = data.nextHearingDate;
  if (hearing && hearing >= today) {
    if (hearing <= addCalendarDays(today, 1)) {
      // The evening before / after the hearing: next date is usually uploaded the same evening.
      return plusDays(s.syncHearingSoonDays);
    }
    if (hearing <= addCalendarDays(today, 7)) return plusDays(s.syncWeekDays);
  }
  return plusDays(s.syncDefaultDays);
}

export interface FetchResult {
  snapshot: SnapshotRow;
  /** true = a provider call was made (false = served from the snapshot). */
  fetched: boolean;
  /** true = what we show changed (or the first fetch). */
  changed: boolean;
  previous: CourtData | null;
}

export const cnrNotFound = () =>
  new AppError(422, 'CNR_NOT_FOUND', 'No court case was found for this CNR. Check the number.');

/** Saves a fresh Case Detail (shared); keeps sync bookkeeping. Returns change info. */
export async function saveCaseDetail(
  ex: Executor,
  cnr: string,
  raw: unknown,
): Promise<Omit<FetchResult, 'fetched'>> {
  const data = normaliseCaseDetail(cnr, raw);
  const hash = dataHash(data);
  const before = await getSnapshot(ex, cnr);
  const s = await courtSettings(ex);
  const disposedAt = isDisposed(data) ? (before?.disposedAt ?? new Date()) : null;
  const linked = await hasActiveLinks(ex, cnr);
  const next = linked ? nextSyncAt(data, disposedAt, s) : null;
  const values = {
    data: JSON.stringify(data) as unknown as Json,
    raw: JSON.stringify(raw ?? null) as unknown as Json,
    data_hash: hash,
    provider_updated_at: data.providerUpdatedAt ? new Date(data.providerUpdatedAt) : null,
    fetched_at: new Date(),
    next_sync_at: next,
    disposed_at: disposedAt,
    sync_failures: 0,
    updated_at: new Date(),
  };
  const r = await ex
    .insertInto('court_case_snapshots')
    .values({ cnr, ...values })
    .onConflict((oc) => oc.column('cnr').doUpdateSet(values))
    .returning(COLS)
    .executeTakeFirstOrThrow();
  await syncOrders(ex, cnr, data, raw);
  return {
    snapshot: toRow(r),
    changed: before === null || before.dataHash !== hash,
    previous: before?.data ?? null,
  };
}

/**
 * The snapshot for a CNR: from our DB when fresher than `freshHours` (no call), else ONE Case Detail
 * call through the gate (parallel callers wait for it). Provider 404 → 422 CNR_NOT_FOUND.
 */
export async function fetchCaseDetail(o: {
  cnr: string;
  trigger: Trigger;
  userId?: string | null;
  /** null = always call (sync after a completed refresh). */
  freshHours?: number | null;
}): Promise<FetchResult> {
  const fresh =
    o.freshHours === undefined ? (await courtSettings()).snapshotFreshHours : o.freshHours;
  let changeInfo: Omit<FetchResult, 'fetched'> | null = null;
  const startedAt = new Date();
  const cachedSnapshot = async () => {
    const s = await getSnapshot(db, o.cnr);
    if (!s) return null;
    // Another caller fetched it while we waited for the in-flight lock.
    if (s.fetchedAt >= startedAt) return s;
    if (fresh === null) return null;
    return Date.now() - s.fetchedAt.getTime() < fresh * 3_600_000 ? s : null;
  };
  try {
    const snapshot = await courtProvider.call<SnapshotRow>({
      endpoint: 'case.detail',
      path: paths.caseDetail(o.cnr),
      trigger: o.trigger,
      userId: o.userId ?? null,
      ref: o.cnr,
      dedupeKey: o.cnr,
      cached: cachedSnapshot,
      store: async (r) => {
        changeInfo = await saveCaseDetail(db, o.cnr, r.data);
        return changeInfo.snapshot;
      },
    });
    const info = changeInfo as Omit<FetchResult, 'fetched'> | null;
    if (info) return { ...info, fetched: true };
    return { snapshot, fetched: false, changed: false, previous: null };
  } catch (err) {
    if (err instanceof CourtProviderError && err.status === 404) throw cnrNotFound();
    if (err instanceof CourtProviderError && err.status === 400) throw cnrNotFound();
    if (err instanceof CourtProviderError) throw providerFailed();
    throw err;
  }
}

/** Recompute next_sync_at after links change (unlinked by everyone → null = never synced). */
export async function rescheduleSync(ex: Executor, cnr: string): Promise<void> {
  const snap = await getSnapshot(ex, cnr);
  if (!snap) return;
  const linked = await hasActiveLinks(ex, cnr);
  const next = linked ? nextSyncAt(snap.data, snap.disposedAt, await courtSettings(ex)) : null;
  await markOrderLinks(ex, cnr, linked);
  await ex
    .updateTable('court_case_snapshots')
    .set({ next_sync_at: next, updated_at: new Date() })
    .where('cnr', '=', cnr)
    .execute();
}

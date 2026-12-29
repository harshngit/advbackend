import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { redis } from '../../lib/redis.js';
import type { Executor } from '../auth/auth.repo.js';
import type { Trigger } from './provider/budget.js';
import { courtProvider, providerEnabled } from './provider/gate.js';
import { paths } from './provider/endpoints.js';

/**
 * Module 17-6b: the court directory with judges, from the FREE court-structure endpoints
 * (states → districts → complexes → courts; courts level has courtNo + judgeName). A weekly walk
 * (Sunday 02:00 IST) runs in small steps, at most 30 requests a minute, from a work queue. A court
 * page refreshes its complexes on demand when older than 24 h (once per complex per 24 h, Redis
 * lock). Complexes map to our courts by code (auto) or by an admin (never overwritten).
 * Public information only: no ratings, no statistics.
 */
export const directoryTiming = { gapMs: 2000, perTick: 30, maxAttempts: 3 };
export const JUDGE_NOT_LISTED = 'Judge not listed';
export const DIRECTORY_FRESH_HOURS = 24;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CODE = /^[A-Za-z0-9]{1,10}$/;
const COMPLEX = /^[A-Za-z0-9._-]{1,40}$/;

const str = (v: unknown, max = 300): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};
const list = (data: unknown): Record<string, unknown>[] =>
  Array.isArray(data)
    ? data.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    : [];

/** "A AND B" → ["A", "B"]; empty / "vacant" / "-" / "NA" → [] (shown as "Judge not listed"). */
export function splitJudges(raw: unknown): string[] {
  const s = str(raw, 500);
  if (!s || /^(-+|na|n\/a|nil|none|vacant|not available|not assigned)$/i.test(s)) return [];
  return [
    ...new Set(
      s
        .split(/\s+AND\s+/i)
        .map((x) => x.trim())
        .filter((x) => x && !/^vacant$/i.test(x)),
    ),
  ].slice(0, 10);
}

// --- Provider steps (through the gate; free endpoints) ------------------------------------------
async function fetchList(
  endpoint: 'structure.states' | 'structure.districts' | 'structure.complexes' | 'structure.courts',
  path: string,
  trigger: Trigger,
  maxWaitMs?: number,
) {
  return courtProvider.call<Record<string, unknown>[]>({
    endpoint,
    path,
    trigger,
    ref: path.split('/court-structure/')[1]?.slice(0, 120) ?? null,
    maxWaitMs,
    store: async (r) => list(r.data),
  });
}

/** Courts our directory maps this complex to: same state + district + complex code (auto). */
async function autoMap(ex: Executor, extId: string) {
  const ext = await ex
    .selectFrom('court_complexes_ext')
    .selectAll()
    .where('id', '=', extId)
    .executeTakeFirst();
  if (!ext || ext.mapping_source === 'admin') return;
  const matches = await ex
    .selectFrom('courts')
    .select('id')
    .where('external_state_code', '=', ext.state_code)
    .where('external_district_code', '=', ext.district_code)
    .where('external_complex_code', '=', ext.complex_code)
    .where('is_active', '=', true)
    .limit(2)
    .execute();
  const courtId = matches.length === 1 ? matches[0]!.id : null;
  if (courtId === ext.court_id) return;
  await ex
    .updateTable('court_complexes_ext')
    .set({
      court_id: courtId,
      mapping_source: courtId ? 'auto' : null,
      updated_at: new Date(),
    })
    .where('id', '=', extId)
    .where((eb) => eb.or([eb('mapping_source', 'is', null), eb('mapping_source', '=', 'auto')]))
    .execute();
}

/** Upserts a complex (from the complexes level). */
async function upsertComplex(c: {
  stateCode: string;
  stateName: string | null;
  districtCode: string;
  districtName: string | null;
  complexCode: string;
  complexName: string | null;
}): Promise<string> {
  const v = {
    state_name: c.stateName,
    district_name: c.districtName,
    complex_name: c.complexName,
    updated_at: new Date(),
  };
  const r = await db
    .insertInto('court_complexes_ext')
    .values({
      state_code: c.stateCode,
      district_code: c.districtCode,
      complex_code: c.complexCode,
      ...v,
    })
    .onConflict((oc) => oc.columns(['state_code', 'district_code', 'complex_code']).doUpdateSet(v))
    .returning('id')
    .executeTakeFirstOrThrow();
  await autoMap(db, r.id);
  return r.id;
}

/** One complex's courtrooms + judges (courts level); judge changes go to the history. */
export async function refreshComplex(
  extId: string,
  trigger: Trigger,
  maxWaitMs?: number,
): Promise<{ courtrooms: number }> {
  const ext = await db
    .selectFrom('court_complexes_ext')
    .selectAll()
    .where('id', '=', extId)
    .executeTakeFirstOrThrow();
  let rooms: Record<string, unknown>[];
  try {
    rooms = await fetchList(
      'structure.courts',
      paths.courts(ext.state_code, ext.district_code, ext.complex_code),
      trigger,
      maxWaitMs,
    );
  } catch (err) {
    await db
      .updateTable('court_complexes_ext')
      .set({ sync_error: err instanceof Error ? err.message.slice(0, 300) : 'error' })
      .where('id', '=', extId)
      .execute();
    throw err;
  }
  const now = new Date();
  await db.transaction().execute(async (trx) => {
    const seen: string[] = [];
    for (const r of rooms) {
      const key = str(r.court, 40) ?? str(r.courtNo, 40);
      if (!key || seen.includes(key)) continue;
      seen.push(key);
      const judges = splitJudges(r.judgeName);
      const v = {
        court_no: str(r.courtNo, 20),
        court_name: str(r.courtName, 300),
        court_division: str(r.courtDivision, 300),
        judge_raw: str(r.judgeName, 500),
        judge_names: judges,
        is_active: true,
        last_seen_at: now,
        updated_at: now,
      };
      const before = await trx
        .selectFrom('courtrooms')
        .select(['id', 'judge_names'])
        .where('complex_ext_id', '=', extId)
        .where('court_key', '=', key)
        .executeTakeFirst();
      const room = await trx
        .insertInto('courtrooms')
        .values({ complex_ext_id: extId, court_key: key, ...v })
        .onConflict((oc) => oc.columns(['complex_ext_id', 'court_key']).doUpdateSet(v))
        .returning('id')
        .executeTakeFirstOrThrow();
      const changed =
        !before || JSON.stringify(before.judge_names ?? []) !== JSON.stringify(judges);
      if (changed) {
        await trx
          .updateTable('courtroom_judge_history')
          .set({ seen_to: now })
          .where('courtroom_id', '=', room.id)
          .where('seen_to', 'is', null)
          .execute();
        if (judges.length > 0) {
          await trx
            .insertInto('courtroom_judge_history')
            .values({ courtroom_id: room.id, judge_names: judges, seen_from: now })
            .execute();
        }
      }
    }
    // Rooms the court no longer lists.
    let gone = trx
      .updateTable('courtrooms')
      .set({ is_active: false, updated_at: now })
      .where('complex_ext_id', '=', extId)
      .where('is_active', '=', true);
    if (seen.length > 0) gone = gone.where('court_key', 'not in', seen);
    await gone.execute();
    await trx
      .updateTable('court_complexes_ext')
      .set({ last_synced_at: now, sync_error: null, updated_at: now })
      .where('id', '=', extId)
      .execute();
  });
  await autoMap(db, extId);
  return { courtrooms: rooms.length };
}

// --- The weekly walk ---------------------------------------------------------------------------
/** Starts a walk unless one is running. Returns the run id, or null when one is running. */
export async function startDirectoryRun(trigger: 'job' | 'admin'): Promise<string | null> {
  const running = await db
    .selectFrom('court_directory_runs')
    .select('id')
    .where('status', '=', 'running')
    .executeTakeFirst();
  if (running) return null;
  try {
    return await db.transaction().execute(async (trx) => {
      const run = await trx
        .insertInto('court_directory_runs')
        .values({ trigger })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('court_directory_queue')
        .values({ run_id: run.id, level: 'root' })
        .execute();
      return run.id;
    });
  } catch {
    return null; // another process started one at the same moment (unique index)
  }
}

type QueueRow = {
  id: string;
  level: string;
  state_code: string | null;
  state_name: string | null;
  district_code: string | null;
  district_name: string | null;
  complex_code: string | null;
  attempts: number;
};

async function processItem(runId: string, q: QueueRow) {
  const enqueue = (rows: Omit<QueueRow, 'id' | 'attempts'>[]) =>
    rows.length === 0
      ? Promise.resolve()
      : db
          .insertInto('court_directory_queue')
          .values(rows.map((r) => ({ run_id: runId, ...r })))
          .execute()
          .then(() => undefined);
  const none = {
    state_code: null,
    state_name: null,
    district_code: null,
    district_name: null,
    complex_code: null,
  };
  if (q.level === 'root') {
    const states = await fetchList('structure.states', paths.states(), 'job');
    await enqueue(
      states
        .map((s) => ({ code: str(s.state, 10), name: str(s.stateName, 120) }))
        .filter((s) => s.code && CODE.test(s.code))
        .map((s) => ({ ...none, level: 'state', state_code: s.code, state_name: s.name })),
    );
  } else if (q.level === 'state') {
    const ds = await fetchList('structure.districts', paths.districts(q.state_code!), 'job');
    await enqueue(
      ds
        .map((d) => ({ code: str(d.districtCode, 10), name: str(d.districtName, 200) }))
        .filter((d) => d.code && CODE.test(d.code))
        .map((d) => ({
          ...none,
          level: 'district',
          state_code: q.state_code,
          state_name: q.state_name,
          district_code: d.code,
          district_name: d.name,
        })),
    );
  } else if (q.level === 'district') {
    const cs = await fetchList(
      'structure.complexes',
      paths.complexes(q.state_code!, q.district_code!),
      'job',
    );
    const rows: Omit<QueueRow, 'id' | 'attempts'>[] = [];
    for (const c of cs) {
      const code = str(c.courtComplexCode, 40);
      if (!code || !COMPLEX.test(code)) continue;
      await upsertComplex({
        stateCode: q.state_code!,
        stateName: q.state_name,
        districtCode: q.district_code!,
        districtName: q.district_name,
        complexCode: code,
        complexName: str(c.courtComplexName, 300),
      });
      rows.push({
        ...none,
        level: 'complex',
        state_code: q.state_code,
        state_name: q.state_name,
        district_code: q.district_code,
        district_name: q.district_name,
        complex_code: code,
      });
    }
    await enqueue(rows);
  } else {
    const ext = await db
      .selectFrom('court_complexes_ext')
      .select('id')
      .where('state_code', '=', q.state_code!)
      .where('district_code', '=', q.district_code!)
      .where('complex_code', '=', q.complex_code!)
      .executeTakeFirstOrThrow();
    await refreshComplex(ext.id, 'job');
  }
}

/** One step of the walk (every minute while a run is open): ≤ perTick requests, gapMs apart. */
export async function directoryTick() {
  if (!providerEnabled()) return { ran: false, reason: 'provider off' };
  const run = await db
    .selectFrom('court_directory_runs')
    .select('id')
    .where('status', '=', 'running')
    .executeTakeFirst();
  if (!run) return { ran: false, reason: 'no run' };
  const items = (await db
    .selectFrom('court_directory_queue')
    .select([
      'id',
      'level',
      'state_code',
      'state_name',
      'district_code',
      'district_name',
      'complex_code',
      'attempts',
    ])
    .where('run_id', '=', run.id)
    .where('done_at', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .limit(directoryTiming.perTick)
    .execute()) as QueueRow[];
  let requests = 0;
  let errors = 0;
  for (const [i, q] of items.entries()) {
    if (i > 0) await sleep(directoryTiming.gapMs);
    requests += 1;
    try {
      await processItem(run.id, q);
      await db
        .updateTable('court_directory_queue')
        .set({ done_at: new Date(), attempts: q.attempts + 1, error: null })
        .where('id', '=', q.id)
        .execute();
    } catch (err) {
      errors += 1;
      const last = q.attempts + 1 >= directoryTiming.maxAttempts;
      logger.warn({ err, level: q.level }, 'court directory step failed');
      await db
        .updateTable('court_directory_queue')
        .set({
          attempts: q.attempts + 1,
          error: err instanceof Error ? err.message.slice(0, 300) : 'error',
          ...(last && { done_at: new Date() }),
        })
        .where('id', '=', q.id)
        .execute();
      // Budget / busy / provider down: stop this step, try again next minute.
      if (!last) break;
    }
  }
  const left = await db
    .selectFrom('court_directory_queue')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('run_id', '=', run.id)
    .where('done_at', 'is', null)
    .executeTakeFirstOrThrow();
  const done = Number(left.n) === 0;
  await db
    .updateTable('court_directory_runs')
    .set((eb) => ({
      requests: eb('requests', '+', requests),
      errors: eb('errors', '+', errors),
      ...(done && { status: 'done', finished_at: new Date() }),
    }))
    .where('id', '=', run.id)
    .execute();
  return { ran: true, requests, errors, done };
}

// --- On demand ----------------------------------------------------------------------------------
/**
 * Before showing a court's judges: complexes older than 24 h are refreshed now (one free call
 * each, at most 3), and each complex at most once per 24 h whoever asks (Redis lock). Failures
 * leave the saved data in place.
 */
export async function refreshCourtIfStale(courtId: string): Promise<void> {
  if (!providerEnabled()) return;
  const stale = await db
    .selectFrom('court_complexes_ext')
    .select('id')
    .where('court_id', '=', courtId)
    .where((eb) =>
      eb.or([
        eb('last_synced_at', 'is', null),
        eb(
          'last_synced_at',
          '<',
          sql<Date>`now() - make_interval(hours => ${DIRECTORY_FRESH_HOURS})`,
        ),
      ]),
    )
    .limit(3)
    .execute();
  for (const s of stale) {
    const got = await redis
      .set(`advo:court:dir:refresh:${s.id}`, '1', 'EX', DIRECTORY_FRESH_HOURS * 3600, 'NX')
      .catch(() => null);
    if (got !== 'OK') continue;
    await refreshComplex(s.id, 'user', 3000).catch((err) =>
      logger.warn({ err }, 'court directory on-demand refresh failed'),
    );
  }
}

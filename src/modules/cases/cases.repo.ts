import { sql, type ExpressionBuilder, type Selectable } from 'kysely';
import { RETENTION } from '../../config/retention.js';
import type { Cases, DB } from '../../db/types.js';
import { containsPattern } from '../../lib/search.js';
import type { Executor } from '../auth/auth.repo.js';

export type CaseRow = Selectable<Cases>;
export type CaseRowWithNext = CaseRow & { next_hearing_purpose: string | null };

/** Deleted cases stay restorable (and listed under status=deleted) for this window. */
const restorableSince = sql<Date>`now() - make_interval(days => ${RETENTION.deletedCasesDays})`;

/** Purpose of the hearing that sets next_hearing_on (the earliest one without an outcome). */
const nextHearingPurpose = (eb: ExpressionBuilder<DB, 'cases'>) =>
  eb
    .selectFrom('hearings as h')
    .select('h.purpose')
    .whereRef('h.case_id', '=', 'cases.id')
    .where('h.outcome', 'is', null)
    .whereRef('h.date', '=', 'cases.next_hearing_on')
    .orderBy('h.id')
    .limit(1)
    .as('next_hearing_purpose');

// --- Cases ------------------------------------------------------------------------------------

/**
 * The caller's case. `live` (default): not deleted. `restorable`: deleted within the restore
 * window. Anything else (another advocate's, purged, too old) → undefined, which callers turn into 404.
 */
export async function findOwnCase(
  db: Executor,
  advocateId: string,
  caseId: string,
  options: { state?: 'live' | 'restorable'; forUpdate?: boolean } = {},
): Promise<CaseRowWithNext | undefined> {
  let q = db
    .selectFrom('cases')
    .selectAll('cases')
    .select(nextHearingPurpose)
    .where('cases.id', '=', caseId)
    .where('cases.advocate_id', '=', advocateId);
  q =
    options.state === 'restorable'
      ? q.where('cases.deleted_at', 'is not', null).where('cases.deleted_at', '>', restorableSince)
      : q.where('cases.deleted_at', 'is', null);
  if (options.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

export async function insertCase(
  db: Executor,
  values: {
    advocate_id: string;
    title: string;
    case_type: string;
    case_no?: string | null;
    cnr?: string | null;
    court_id?: string | null;
    courtroom?: string | null;
    judge?: string | null;
    act?: string | null;
    stage?: string | null;
    opponent?: string | null;
    filed_on?: string | null;
    client_name?: string | null;
    client_phone?: string | null;
    client_invited_at?: Date | null;
    shared_with_client?: boolean;
    fees_shared_with_client?: boolean;
  },
): Promise<string> {
  const row = await db.insertInto('cases').values(values).returning('id').executeTakeFirstOrThrow();
  return row.id;
}

export type CaseUpdate = Partial<{
  title: string;
  case_type: string;
  case_no: string | null;
  cnr: string | null;
  court_id: string | null;
  courtroom: string | null;
  judge: string | null;
  act: string | null;
  stage: string | null;
  opponent: string | null;
  filed_on: string | null;
  client_name: string | null;
  client_phone: string | null;
  client_invited_at: Date | null;
  shared_with_client: boolean;
  fees_shared_with_client: boolean;
  disposed: boolean;
  deleted_at: Date | null;
}>;

export async function updateCase(db: Executor, caseId: string, set: CaseUpdate): Promise<void> {
  await db
    .updateTable('cases')
    .set({ ...set, updated_at: new Date() })
    .where('id', '=', caseId)
    .execute();
}

/** Another live case of this advocate with the same CNR (the unique index's rule). */
export async function cnrTaken(
  db: Executor,
  advocateId: string,
  cnr: string,
  exceptCaseId?: string,
): Promise<boolean> {
  let q = db
    .selectFrom('cases')
    .select('id')
    .where('advocate_id', '=', advocateId)
    .where('cnr', '=', cnr)
    .where('deleted_at', 'is', null);
  if (exceptCaseId) q = q.where('id', '!=', exceptCaseId);
  return (await q.executeTakeFirst()) !== undefined;
}

export interface CaseListFilters {
  advocateId: string;
  status: 'active' | 'disposed' | 'all' | 'deleted';
  q?: string;
  courtId?: string;
  type?: string;
  sort: '-createdAt' | 'nextHearing';
  /** Keyset: -createdAt → [id]; nextHearing → [next_hearing_on | null, id]. */
  after?: { nextHearingOn: string | null; id: string };
  limit: number;
}

/**
 * Cases of one advocate. Newest first by id (UUIDv7 ids are time-ordered, so id order = creation
 * order), or by next hearing (earliest first, cases without one last). Fetches limit + 1.
 */
export async function listCases(db: Executor, f: CaseListFilters): Promise<CaseRowWithNext[]> {
  let q = db
    .selectFrom('cases')
    .selectAll('cases')
    .select(nextHearingPurpose)
    .where('cases.advocate_id', '=', f.advocateId);

  if (f.status === 'deleted') {
    q = q.where('cases.deleted_at', 'is not', null).where('cases.deleted_at', '>', restorableSince);
  } else {
    q = q.where('cases.deleted_at', 'is', null);
    if (f.status === 'active') q = q.where('cases.disposed', '=', false);
    if (f.status === 'disposed') q = q.where('cases.disposed', '=', true);
  }
  if (f.courtId) q = q.where('cases.court_id', '=', f.courtId);
  if (f.type) q = q.where('cases.case_type', '=', f.type);
  if (f.q) {
    const pattern = containsPattern(f.q);
    q = q.where((eb) =>
      eb.or([
        eb('cases.title', 'ilike', pattern),
        eb('cases.case_no', 'ilike', pattern),
        eb('cases.cnr', 'ilike', pattern),
        eb('cases.client_name', 'ilike', pattern),
        eb('cases.opponent', 'ilike', pattern),
      ]),
    );
  }

  if (f.sort === 'nextHearing') {
    if (f.after) {
      const { nextHearingOn, id } = f.after;
      q =
        nextHearingOn === null
          ? q.where('cases.next_hearing_on', 'is', null).where('cases.id', '>', id)
          : q.where((eb) =>
              eb.or([
                eb('cases.next_hearing_on', 'is', null),
                eb('cases.next_hearing_on', '>', nextHearingOn),
                eb.and([eb('cases.next_hearing_on', '=', nextHearingOn), eb('cases.id', '>', id)]),
              ]),
            );
    }
    q = q.orderBy(sql`cases.next_hearing_on asc nulls last`).orderBy('cases.id', 'asc');
  } else {
    if (f.after) q = q.where('cases.id', '<', f.after.id);
    q = q.orderBy('cases.id', 'desc');
  }
  return q.limit(f.limit + 1).execute();
}

/**
 * cases.next_hearing_on = the earliest hearing without an outcome (null if none). Recomputed in the
 * same transaction as every hearing change, so it never goes stale; a passed hearing without an
 * outcome stays "next" (shown as overdue).
 */
export async function recomputeNextHearing(db: Executor, caseId: string): Promise<void> {
  await db
    .updateTable('cases')
    .set((eb) => ({
      next_hearing_on: eb
        .selectFrom('hearings')
        .select((h) => h.fn.min('date').as('d'))
        .where('case_id', '=', caseId)
        .where('outcome', 'is', null),
      updated_at: new Date(),
    }))
    .where('id', '=', caseId)
    .execute();
}

/** GET /v1/advocates/me stats.cases: live cases that are not disposed. */
export async function countOpenCases(db: Executor, advocateId: string): Promise<number> {
  const row = await db
    .selectFrom('cases')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('advocate_id', '=', advocateId)
    .where('deleted_at', 'is', null)
    .where('disposed', '=', false)
    .executeTakeFirstOrThrow();
  return row.n;
}

export async function countDocuments(db: Executor, caseId: string): Promise<number> {
  const row = await db
    .selectFrom('documents')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('case_id', '=', caseId)
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  return row.n;
}

// --- Hearings ---------------------------------------------------------------------------------

export async function insertHearing(
  db: Executor,
  values: {
    case_id: string;
    date: string;
    purpose?: string | null;
    courtroom?: string | null;
    item_no?: number | null;
    source?: 'manual' | 'court';
    court_key?: string | null;
  },
) {
  return db.insertInto('hearings').values(values).returningAll().executeTakeFirstOrThrow();
}

export async function findHearing(
  db: Executor,
  caseId: string,
  hearingId: string,
  options: { forUpdate?: boolean } = {},
) {
  let q = db
    .selectFrom('hearings')
    .selectAll()
    .where('id', '=', hearingId)
    .where('case_id', '=', caseId);
  if (options.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

export type HearingRow = NonNullable<Awaited<ReturnType<typeof findHearing>>>;

export async function hearingOnDate(db: Executor, caseId: string, date: string) {
  return db
    .selectFrom('hearings')
    .select('id')
    .where('case_id', '=', caseId)
    .where('date', '=', date)
    .executeTakeFirst();
}

export async function updateHearing(
  db: Executor,
  hearingId: string,
  set: Partial<{
    date: string;
    purpose: string | null;
    courtroom: string | null;
    item_no: number | null;
    outcome: string | null;
  }>,
): Promise<HearingRow> {
  return db
    .updateTable('hearings')
    .set({ ...set, updated_at: new Date() })
    .where('id', '=', hearingId)
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function deleteHearing(db: Executor, hearingId: string): Promise<void> {
  await db.deleteFrom('hearings').where('id', '=', hearingId).execute();
}

/**
 * Hearings of a case. upcoming: date >= today, earliest first. past: date < today, latest first.
 * No filter: latest first. Keyset on (date, id). Fetches limit + 1.
 */
export async function listHearings(
  db: Executor,
  f: {
    caseId: string;
    when?: 'upcoming' | 'past';
    today: string;
    after?: { date: string; id: string };
    limit: number;
  },
): Promise<HearingRow[]> {
  let q = db.selectFrom('hearings').selectAll().where('case_id', '=', f.caseId);
  const ascending = f.when === 'upcoming';
  if (f.when === 'upcoming') q = q.where('date', '>=', f.today);
  if (f.when === 'past') q = q.where('date', '<', f.today);
  if (f.after) {
    const { date, id } = f.after;
    q = ascending
      ? q.where(sql<boolean>`(date, id) > (${date}::date, ${id}::uuid)`)
      : q.where(sql<boolean>`(date, id) < (${date}::date, ${id}::uuid)`);
  }
  const dir = ascending ? 'asc' : 'desc';
  return q
    .orderBy('date', dir)
    .orderBy('id', dir)
    .limit(f.limit + 1)
    .execute();
}

// --- Case notes -------------------------------------------------------------------------------

const noteQuery = (db: Executor) =>
  db
    .selectFrom('case_notes as n')
    .innerJoin('users as u', 'u.id', 'n.author_id')
    .select([
      'n.id',
      'n.case_id',
      'n.author_id',
      'n.body',
      'n.internal',
      'n.created_at',
      'n.updated_at',
      'u.full_name as author_name',
    ]);

export type NoteRow = NonNullable<Awaited<ReturnType<typeof findNote>>>;

export async function findNote(db: Executor, caseId: string, noteId: string) {
  return noteQuery(db)
    .where('n.id', '=', noteId)
    .where('n.case_id', '=', caseId)
    .executeTakeFirst();
}

export async function insertNote(
  db: Executor,
  values: { case_id: string; author_id: string; body: string; internal: boolean },
): Promise<string> {
  const row = await db
    .insertInto('case_notes')
    .values(values)
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function updateNote(
  db: Executor,
  noteId: string,
  set: Partial<{ body: string; internal: boolean }>,
): Promise<void> {
  await db
    .updateTable('case_notes')
    .set({ ...set, updated_at: new Date() })
    .where('id', '=', noteId)
    .execute();
}

export async function deleteNote(db: Executor, noteId: string): Promise<void> {
  await db.deleteFrom('case_notes').where('id', '=', noteId).execute();
}

/** Newest first (UUIDv7 id order). Fetches limit + 1. */
export async function listNotes(
  db: Executor,
  f: { caseId: string; afterId?: string; limit: number },
) {
  let q = noteQuery(db).where('n.case_id', '=', f.caseId);
  if (f.afterId) q = q.where('n.id', '<', f.afterId);
  return q
    .orderBy('n.id', 'desc')
    .limit(f.limit + 1)
    .execute();
}

// --- Fees -------------------------------------------------------------------------------------

export async function insertFee(
  db: Executor,
  values: { case_id: string; date: string; label: string; amount_paise: number; received: boolean },
) {
  return db.insertInto('fee_entries').values(values).returningAll().executeTakeFirstOrThrow();
}

export async function findFee(db: Executor, caseId: string, feeId: string) {
  return db
    .selectFrom('fee_entries')
    .selectAll()
    .where('id', '=', feeId)
    .where('case_id', '=', caseId)
    .executeTakeFirst();
}

export type FeeRow = NonNullable<Awaited<ReturnType<typeof findFee>>>;

export async function updateFee(
  db: Executor,
  feeId: string,
  set: Partial<{ date: string; label: string; amount_paise: number; received: boolean }>,
): Promise<FeeRow> {
  return db
    .updateTable('fee_entries')
    .set({ ...set, updated_at: new Date() })
    .where('id', '=', feeId)
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function deleteFee(db: Executor, feeId: string): Promise<void> {
  await db.deleteFrom('fee_entries').where('id', '=', feeId).execute();
}

/** Latest first by (date, id). Fetches limit + 1. */
export async function listFees(
  db: Executor,
  f: { caseId: string; after?: { date: string; id: string }; limit: number },
): Promise<FeeRow[]> {
  let q = db.selectFrom('fee_entries').selectAll().where('case_id', '=', f.caseId);
  if (f.after) {
    q = q.where(sql<boolean>`(date, id) < (${f.after.date}::date, ${f.after.id}::uuid)`);
  }
  return q
    .orderBy('date', 'desc')
    .orderBy('id', 'desc')
    .limit(f.limit + 1)
    .execute();
}

/** Sums in paise (bigint in SQL; returned as numbers, safe below 2^53). */
export async function feeTotals(
  db: Executor,
  caseId: string,
): Promise<{ total: number; received: number }> {
  const row = await db
    .selectFrom('fee_entries')
    .select([
      sql<string>`coalesce(sum(amount_paise), 0)`.as('total'),
      sql<string>`coalesce(sum(amount_paise) filter (where received), 0)`.as('received'),
    ])
    .where('case_id', '=', caseId)
    .executeTakeFirstOrThrow();
  return { total: Number(row.total), received: Number(row.received) };
}

// --- Purge (job purge.cases, src/jobs/jobs.ts) -------------------------------------------------

/**
 * Hard-deletes cases deleted more than RETENTION.deletedCasesDays ago (hearings, notes and fees
 * cascade; documents keep their file with case_id = null). Returns how many were purged.
 */
export async function purgeDeletedCases(db: Executor): Promise<number> {
  const result = await db
    .deleteFrom('cases')
    .where('deleted_at', 'is not', null)
    .where('deleted_at', '<=', restorableSince)
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

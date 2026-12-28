import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isDateValue, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { todayIst } from '../../lib/istDate.js';
import type { Executor } from '../auth/auth.repo.js';
import { findOwnLiveCase } from './case-access.js';
import { caseDisposed, caseNotFound, iso } from './cases.errors.js';
import { caseHooks, type HearingChange } from './cases.hooks.js';
import * as repo from './cases.repo.js';
import type {
  CreateHearingBody,
  HearingItem,
  ListHearingsQuery,
  PatchHearingBody,
} from './cases.schemas.js';

/** How many hearings GET /v1/cases/:id embeds: every upcoming one (up to 50) + the last 10 past. */
const DETAIL_UPCOMING = 50;
const DETAIL_PAST = 10;

const hearingNotFound = () => AppError.notFound('Hearing not found.');

export function toHearingItem(row: repo.HearingRow): HearingItem {
  return {
    id: row.id,
    caseId: row.case_id,
    date: row.date,
    purpose: row.purpose,
    courtroom: row.courtroom,
    itemNo: row.item_no,
    outcome: row.outcome,
    source: row.source === 'court' ? 'court' : 'manual',
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

async function changed(
  trx: Executor,
  advocateId: string,
  row: repo.HearingRow,
  change: HearingChange['change'],
) {
  await repo.recomputeNextHearing(trx, row.case_id);
  await caseHooks.onHearingChanged(trx, {
    hearingId: row.id,
    caseId: row.case_id,
    advocateId,
    change,
  });
}

/**
 * Adds a hearing inside the caller's transaction (also used by case create, and later by CNR
 * save-to-diary). Locks the case, refuses a disposed case (409 CASE_DISPOSED), keeps
 * next_hearing_on in step and calls the Module 7 hook. Missing / other advocate's case → 404.
 */
export async function addHearing(
  trx: Executor,
  advocateId: string,
  caseId: string,
  input: CreateHearingBody,
  options: { skipDisposedCheck?: boolean; source?: 'manual' | 'court'; courtKey?: string } = {},
): Promise<repo.HearingRow> {
  const c = await findOwnLiveCase(trx, advocateId, caseId, { forUpdate: true });
  if (!c) throw caseNotFound();
  if (c.disposed && !options.skipDisposedCheck) throw caseDisposed();
  const row = await repo.insertHearing(trx, {
    case_id: caseId,
    date: input.date,
    purpose: input.purpose ?? null,
    courtroom: input.courtroom ?? null,
    item_no: input.itemNo ?? null,
    ...(options.source && { source: options.source }),
    ...(options.courtKey && { court_key: options.courtKey }),
  });
  await changed(trx, advocateId, row, 'created');
  return row;
}

/** For GET /v1/cases/:id: upcoming hearings (earliest first), then the latest past ones. */
export async function hearingsForDetail(
  executor: Executor,
  caseId: string,
): Promise<HearingItem[]> {
  const today = todayIst();
  const [upcoming, past] = await Promise.all([
    repo.listHearings(executor, { caseId, when: 'upcoming', today, limit: DETAIL_UPCOMING }),
    repo.listHearings(executor, { caseId, when: 'past', today, limit: DETAIL_PAST }),
  ]);
  return [...upcoming.slice(0, DETAIL_UPCOMING), ...past.slice(0, DETAIL_PAST)].map(toHearingItem);
}

/** GET /v1/cases/:id/hearings. */
export async function listHearings(
  advocateId: string,
  caseId: string,
  query: ListHearingsQuery,
): Promise<{ items: HearingItem[]; nextCursor: string | null }> {
  if (!(await findOwnLiveCase(db, advocateId, caseId))) throw caseNotFound();
  let after: { date: string; id: string } | undefined;
  if (query.cursor) {
    const [date, id] = decodeCursor(query.cursor, [isDateValue, isUuidValue]);
    after = { date: date!, id: id! };
  }
  const rows = await repo.listHearings(db, {
    caseId,
    when: query.when,
    today: todayIst(),
    after,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toHearingItem),
    nextCursor: rows.length > query.limit && last ? encodeCursor([last.date, last.id]) : null,
  };
}

/** POST /v1/cases/:id/hearings. */
export async function createHearing(
  advocateId: string,
  caseId: string,
  input: CreateHearingBody,
): Promise<HearingItem> {
  const row = await db.transaction().execute((trx) => addHearing(trx, advocateId, caseId, input));
  return toHearingItem(row);
}

/**
 * PATCH /v1/cases/:id/hearings/:hid. An outcome can only be recorded once the date has come
 * (IST): 422 HEARING_NOT_HELD_YET. outcome: null re-opens the hearing.
 */
export async function updateHearing(
  advocateId: string,
  caseId: string,
  hearingId: string,
  patch: PatchHearingBody,
): Promise<HearingItem> {
  const row = await db.transaction().execute(async (trx) => {
    if (!(await findOwnLiveCase(trx, advocateId, caseId, { forUpdate: true }))) {
      throw caseNotFound();
    }
    const current = await repo.findHearing(trx, caseId, hearingId, { forUpdate: true });
    if (!current) throw hearingNotFound();

    const date = patch.date ?? current.date;
    const outcome = patch.outcome !== undefined ? patch.outcome : current.outcome;
    if (outcome !== null && date > todayIst()) {
      throw AppError.businessRule(
        'HEARING_NOT_HELD_YET',
        'You can record the outcome on or after the hearing date.',
      );
    }
    const updated = await repo.updateHearing(trx, hearingId, {
      ...(patch.date !== undefined && { date: patch.date }),
      ...(patch.purpose !== undefined && { purpose: patch.purpose }),
      ...(patch.courtroom !== undefined && { courtroom: patch.courtroom }),
      ...(patch.itemNo !== undefined && { item_no: patch.itemNo }),
      ...(patch.outcome !== undefined && { outcome: patch.outcome }),
    });
    await changed(trx, advocateId, updated, 'updated');
    return updated;
  });
  return toHearingItem(row);
}

/** DELETE /v1/cases/:id/hearings/:hid (a hearing entered by mistake). Hard delete. */
export async function deleteHearing(
  advocateId: string,
  caseId: string,
  hearingId: string,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    if (!(await findOwnLiveCase(trx, advocateId, caseId, { forUpdate: true }))) {
      throw caseNotFound();
    }
    const current = await repo.findHearing(trx, caseId, hearingId, { forUpdate: true });
    if (!current) throw hearingNotFound();
    await repo.deleteHearing(trx, hearingId);
    await changed(trx, advocateId, current, 'deleted');
  });
}

import { assertEntitlement } from '../billing/entitlements.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isDateOrNull, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { todayIst } from '../../lib/istDate.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { isUniqueViolation } from '../auth/auth.errors.js';
import { findCourtItemRows } from '../courts/courts.repo.js';
import type { CourtItemLive } from '../courts/courts.schemas.js';
import { findActiveCourt, toCourtItem } from '../courts/courts.service.js';
import { liveFieldsOf, liveLinksFor } from '../court-data/live-links.js';
import { publish } from '../../realtime/publish.js';
import { avatarUrlFor } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { findOwnLiveCase } from './case-access.js';
import { bodyFieldError, caseDisposed, caseNotFound, iso } from './cases.errors.js';
import { caseHooks } from './cases.hooks.js';
import * as repo from './cases.repo.js';
import type {
  CaseDetail,
  CaseItem,
  CaseType,
  CreateCaseBody,
  ListCasesQuery,
  PatchCaseBody,
} from './cases.schemas.js';
import { totalsFor } from './fees.service.js';
import { addHearing, hearingsForDetail } from './hearings.service.js';
import { latestNotes } from './notes.service.js';

export { findOwnLiveCase } from './case-access.js';
export { addHearing } from './hearings.service.js';

/** Who is calling, for ownership and the audit log. */
export interface Caller {
  userId: string;
  ip: string | null;
}

const CNR_INDEX = 'cases_advocate_cnr_key';

const cnrExists = () =>
  AppError.conflict('CASE_CNR_EXISTS', 'You already have a case with this CNR.');

// --- Serializers ------------------------------------------------------------------------------

function hearingStatus(row: repo.CaseRow, today: string): CaseItem['hearingStatus'] {
  const next = row.next_hearing_on;
  if (row.disposed || !next) return 'none';
  if (next < today) return 'overdue';
  return next === today ? 'today' : 'upcoming';
}

export function toCaseItem(
  row: repo.CaseRowWithNext,
  court: CourtItemLive | null,
  today = todayIst(),
): CaseItem {
  const hasClient =
    row.client_name !== null || row.client_phone !== null || row.client_user_id !== null;
  return {
    id: row.id,
    title: row.title,
    caseNo: row.case_no,
    cnr: row.cnr,
    court,
    courtroom: row.courtroom,
    judge: row.judge,
    type: row.case_type as CaseType | null,
    act: row.act,
    stage: row.stage,
    opponent: row.opponent,
    filedOn: row.filed_on,
    nextHearingOn: row.next_hearing_on,
    nextHearing: row.next_hearing_on
      ? { date: row.next_hearing_on, purpose: row.next_hearing_purpose }
      : null,
    hearingStatus: hearingStatus(row, today),
    disposed: row.disposed,
    sharedWithClient: row.shared_with_client,
    feesSharedWithClient: row.fees_shared_with_client,
    client: hasClient
      ? {
          name: row.client_name,
          phone: row.client_phone,
          linked: row.client_user_id !== null,
          invitedAt: iso(row.client_invited_at),
        }
      : null,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
    deletedAt: iso(row.deleted_at),
  };
}

/** Serializes rows with one court lookup for the whole page (shared court serializer). */
async function toCaseItems(executor: Executor, rows: repo.CaseRowWithNext[]): Promise<CaseItem[]> {
  const ids = [...new Set(rows.map((r) => r.court_id).filter((id): id is string => id !== null))];
  const live = await liveLinksFor(ids);
  const courts = new Map(
    (await findCourtItemRows(executor, ids)).map((c) => [
      c.id,
      { ...toCourtItem(c), ...liveFieldsOf(live, c.id) },
    ]),
  );
  const today = todayIst();
  return rows.map((r) =>
    toCaseItem(r, r.court_id ? (courts.get(r.court_id) ?? null) : null, today),
  );
}

async function loadCaseItem(executor: Executor, advocateId: string, caseId: string) {
  const row = await findOwnLiveCase(executor, advocateId, caseId);
  if (!row) throw caseNotFound();
  const [item] = await toCaseItems(executor, [row]);
  return item!;
}

// --- Shared rules -----------------------------------------------------------------------------

async function assertCourt(executor: Executor, courtId: string | null | undefined) {
  if (courtId && !(await findActiveCourt(executor, courtId))) {
    throw bodyFieldError('courtId', 'Pick a court from the list.');
  }
}

async function assertCnrFree(
  executor: Executor,
  advocateId: string,
  cnr: string | null | undefined,
  exceptCaseId?: string,
) {
  if (cnr && (await repo.cnrTaken(executor, advocateId, cnr, exceptCaseId))) throw cnrExists();
}

/** Runs a write that may hit the (advocate, cnr) unique index; turns that into CASE_CNR_EXISTS. */
async function guardCnr<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isUniqueViolation(err, CNR_INDEX)) throw cnrExists();
    throw err;
  }
}

async function auditInvite(trx: Executor, caller: Caller, caseId: string) {
  await insertAudit(trx, {
    actorType: 'user',
    actorId: caller.userId,
    action: 'case.client_invite',
    targetType: 'case',
    targetId: caseId,
    ip: caller.ip,
  });
}

// --- For later modules (leads convert, CNR save-to-diary) --------------------------------------

/**
 * Creates a case inside the caller's transaction (spec-v1 §8.1 fields). Checks the court and the
 * CNR; with nextHearingOn, adds that hearing. With inviteClient, records the invite + audit row;
 * the caller emits `case.client_invited` after commit (see createCaseForAdvocate). Never links a
 * client account (plans/06-cases.md Q1). Returns the new case id.
 */
export async function createCase(
  trx: Executor,
  caller: Caller,
  input: CreateCaseBody,
): Promise<string> {
  await assertCourt(trx, input.courtId);
  await assertCnrFree(trx, caller.userId, input.cnr);
  await assertEntitlement(trx, caller.userId, 'activeCasesMax');
  const invite = input.inviteClient === true && !!input.client?.phone;

  const caseId = await guardCnr(() =>
    repo.insertCase(trx, {
      advocate_id: caller.userId,
      title: input.title,
      case_type: input.type,
      case_no: input.caseNo ?? null,
      cnr: input.cnr ?? null,
      court_id: input.courtId ?? null,
      courtroom: input.courtroom ?? null,
      judge: input.judge ?? null,
      act: input.act ?? null,
      stage: input.stage ?? null,
      opponent: input.opponent ?? null,
      filed_on: input.filedOn ?? null,
      client_name: input.client?.name ?? null,
      client_phone: input.client?.phone ?? null,
      client_invited_at: invite ? new Date() : null,
      ...(input.sharedWithClient !== undefined && { shared_with_client: input.sharedWithClient }),
      ...(input.feesSharedWithClient !== undefined && {
        fees_shared_with_client: input.feesSharedWithClient,
      }),
    }),
  );

  if (input.nextHearingOn) {
    await addHearing(trx, caller.userId, caseId, { date: input.nextHearingOn });
  }
  if (invite) await auditInvite(trx, caller, caseId);
  return caseId;
}

// --- Routes -----------------------------------------------------------------------------------

/** POST /v1/cases. */
export async function createCaseForAdvocate(
  caller: Caller,
  input: CreateCaseBody,
): Promise<CaseItem> {
  const caseId = await db.transaction().execute((trx) => createCase(trx, caller, input));
  if (input.inviteClient) {
    // SMS to the client's phone: no SMS provider yet, so this is logged only (no recipients).
    void notify('case.client_invited', { data: { caseId, advocateId: caller.userId } });
  }
  return loadCaseItem(db, caller.userId, caseId);
}

/** GET /v1/cases. */
export async function listCases(
  caller: Caller,
  query: ListCasesQuery,
): Promise<{ items: CaseItem[]; nextCursor: string | null }> {
  let after: repo.CaseListFilters['after'];
  if (query.cursor) {
    if (query.sort === 'nextHearing') {
      const [date, id] = decodeCursor(query.cursor, [isDateOrNull, isUuidValue]);
      after = { nextHearingOn: date ?? null, id: id! };
    } else {
      const [id] = decodeCursor(query.cursor, [isUuidValue]);
      after = { nextHearingOn: null, id: id! };
    }
  }
  const rows = await repo.listCases(db, {
    advocateId: caller.userId,
    status: query.status,
    q: query.q || undefined,
    courtId: query.courtId,
    type: query.type,
    sort: query.sort,
    after,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > query.limit && last
      ? encodeCursor(query.sort === 'nextHearing' ? [last.next_hearing_on, last.id] : [last.id])
      : null;
  return { items: await toCaseItems(db, page), nextCursor };
}

/** The account linked to the case (name + photo only), or null. Never its phone or email. */
async function linkedAccount(
  executor: Executor,
  caseId: string,
): Promise<NonNullable<CaseDetail['client']>['account']> {
  const u = await executor
    .selectFrom('cases as c')
    .innerJoin('users as u', 'u.id', 'c.client_user_id')
    .select(['u.id', 'u.full_name', 'u.avatar_file_id'])
    .where('c.id', '=', caseId)
    .where('u.deleted_at', 'is', null)
    .executeTakeFirst();
  if (!u) return null;
  return {
    id: u.id,
    name: u.full_name ?? 'Advo360 user',
    photoUrl: await avatarUrlFor(u.avatar_file_id),
  };
}

/** GET /v1/cases/:id: case + linked client + hearings + latest notes + fee totals + documents. */
export async function getCaseDetail(caller: Caller, caseId: string): Promise<CaseDetail> {
  const item = await loadCaseItem(db, caller.userId, caseId);
  const [account, hearings, notes, fees, documentCount] = await Promise.all([
    item.client?.linked ? linkedAccount(db, caseId) : null,
    hearingsForDetail(db, caseId),
    latestNotes(db, caseId),
    totalsFor(db, caseId),
    repo.countDocuments(db, caseId),
  ]);
  const client = item.client && { ...item.client, account };
  return { ...item, client, hearings, notes, fees, documentCount };
}

/** PATCH /v1/cases/:id. */
export async function updateCase(
  caller: Caller,
  caseId: string,
  patch: PatchCaseBody,
): Promise<CaseItem> {
  let invited = false;
  let sharedTo: string | null = null;
  await db.transaction().execute(async (trx) => {
    const row = await findOwnLiveCase(trx, caller.userId, caseId, { forUpdate: true });
    if (!row) throw caseNotFound();

    if (patch.courtId !== undefined) await assertCourt(trx, patch.courtId);
    if (patch.cnr) await assertCnrFree(trx, caller.userId, patch.cnr, caseId);

    const set: repo.CaseUpdate = {
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.type !== undefined && { case_type: patch.type }),
      ...(patch.caseNo !== undefined && { case_no: patch.caseNo }),
      ...(patch.cnr !== undefined && { cnr: patch.cnr }),
      ...(patch.courtId !== undefined && { court_id: patch.courtId }),
      ...(patch.courtroom !== undefined && { courtroom: patch.courtroom }),
      ...(patch.judge !== undefined && { judge: patch.judge }),
      ...(patch.act !== undefined && { act: patch.act }),
      ...(patch.stage !== undefined && { stage: patch.stage }),
      ...(patch.opponent !== undefined && { opponent: patch.opponent }),
      ...(patch.filedOn !== undefined && { filed_on: patch.filedOn }),
      ...(patch.disposed !== undefined && { disposed: patch.disposed }),
      ...(patch.sharedWithClient !== undefined && { shared_with_client: patch.sharedWithClient }),
      ...(patch.feesSharedWithClient !== undefined && {
        fees_shared_with_client: patch.feesSharedWithClient,
      }),
    };
    if (patch.client !== undefined) {
      set.client_name = patch.client?.name ?? null;
      set.client_phone = patch.client?.phone ?? null;
    }

    if (patch.inviteClient) {
      const phone = patch.client !== undefined ? (patch.client?.phone ?? null) : row.client_phone;
      if (!phone)
        throw bodyFieldError('client.phone', "Add the client's mobile number to invite them.");
      set.client_invited_at = new Date();
      invited = true;
    }

    // nextHearingOn is derived from hearings: sending a date adds a hearing on it (if none yet).
    if (patch.nextHearingOn) {
      if (patch.disposed ?? row.disposed) throw caseDisposed();
      if (!(await repo.hearingOnDate(trx, caseId, patch.nextHearingOn))) {
        await addHearing(
          trx,
          caller.userId,
          caseId,
          { date: patch.nextHearingOn },
          { skipDisposedCheck: true },
        );
      }
    }

    if (Object.keys(set).length > 0) {
      await guardCnr(() => repo.updateCase(trx, caseId, set));
    }
    if (patch.disposed !== undefined && patch.disposed !== row.disposed) {
      await caseHooks.onCaseDisposedChanged(trx, caseId);
    }

    const shareBefore = {
      sharedWithClient: row.shared_with_client,
      feesSharedWithClient: row.fees_shared_with_client,
    };
    const shareAfter = {
      sharedWithClient: set.shared_with_client ?? row.shared_with_client,
      feesSharedWithClient: set.fees_shared_with_client ?? row.fees_shared_with_client,
    };
    if (
      shareBefore.sharedWithClient !== shareAfter.sharedWithClient ||
      shareBefore.feesSharedWithClient !== shareAfter.feesSharedWithClient
    ) {
      await insertAudit(trx, {
        actorType: 'user',
        actorId: caller.userId,
        action: 'case.share_change',
        targetType: 'case',
        targetId: caseId,
        ip: caller.ip,
        meta: { before: shareBefore, after: shareAfter },
      });
    }
    // Module 15c: turning sharing on for a linked client tells them (case.shared).
    if (!shareBefore.sharedWithClient && shareAfter.sharedWithClient && row.client_user_id) {
      sharedTo = row.client_user_id;
    }
    if (invited) await auditInvite(trx, caller, caseId);
  });
  if (sharedTo) await notifyCaseShared(sharedTo, caseId);
  if (invited) void notify('case.client_invited', { data: { caseId, advocateId: caller.userId } });
  return loadCaseItem(db, caller.userId, caseId);
}

/** DELETE /v1/cases/:id: soft delete, restorable for 30 days (spec-v1 §8.1). */
export async function deleteCase(caller: Caller, caseId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await findOwnLiveCase(trx, caller.userId, caseId, { forUpdate: true });
    if (!row) throw caseNotFound();
    await repo.updateCase(trx, caseId, { deleted_at: new Date() });
    await caseHooks.onCaseDeleted(trx, caseId);
    await insertAudit(trx, {
      actorType: 'user',
      actorId: caller.userId,
      action: 'case.delete',
      targetType: 'case',
      targetId: caseId,
      ip: caller.ip,
    });
  });
}

/** POST /v1/cases/:id/restore: within 30 days of the delete; later → 404. */
export async function restoreCase(caller: Caller, caseId: string): Promise<CaseItem> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findOwnCase(trx, caller.userId, caseId, {
      state: 'restorable',
      forUpdate: true,
    });
    if (!row) throw caseNotFound();
    // Another live case may have taken this CNR in the meantime.
    await assertCnrFree(trx, caller.userId, row.cnr, caseId);
    await guardCnr(() => repo.updateCase(trx, caseId, { deleted_at: null }));
    await caseHooks.onCaseRestored(trx, caseId);
    await insertAudit(trx, {
      actorType: 'user',
      actorId: caller.userId,
      action: 'case.restore',
      targetType: 'case',
      targetId: caseId,
      ip: caller.ip,
    });
  });
  return loadCaseItem(db, caller.userId, caseId);
}

/** GET /v1/advocates/me stats.cases. */
export const countOpenCases = (advocateId: string) => repo.countOpenCases(db, advocateId);

/** Module 15c: push + in-app row to the client a case was just shared with (generic text). */
export async function notifyCaseShared(clientUserId: string, caseId: string): Promise<void> {
  await notify('case.shared', {
    recipients: [clientUserId],
    data: { caseId },
    dedupeKey: `case.shared:${caseId}:${Date.now()}`,
  });
  publish(`user:${clientUserId}`, 'me:changed', { fields: ['counts'] });
}

/**
 * DELETE /v1/cases/:id/client-link (Module 15c): the advocate removes the client's link (the
 * client loses the view at once; re-linking needs a new consultation request). Audited.
 * Not my case / deleted / no client linked → 404.
 */
export async function unlinkClient(caller: Caller, caseId: string): Promise<void> {
  const clientUserId = await db.transaction().execute(async (trx) => {
    const row = await findOwnLiveCase(trx, caller.userId, caseId, { forUpdate: true });
    if (!row || !row.client_user_id) throw caseNotFound();
    await trx
      .updateTable('cases')
      .set({ client_user_id: null, client_linked_at: null, client_link_consultation_id: null })
      .where('id', '=', caseId)
      .execute();
    await insertAudit(trx, {
      actorType: 'user',
      actorId: caller.userId,
      action: 'case.client_unlink',
      targetType: 'case',
      targetId: caseId,
      ip: caller.ip,
      meta: { clientUserId: row.client_user_id },
    });
    return row.client_user_id;
  });
  publish(`user:${clientUserId}`, 'me:changed', { fields: ['counts'] });
}

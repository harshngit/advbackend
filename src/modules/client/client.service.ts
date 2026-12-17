import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { notBlockedSql } from '../../lib/blocks.js';
import { decrypt } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { todayIst } from '../../lib/istDate.js';
import { publish } from '../../realtime/publish.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { clientCasesQuery } from '../cases/case-access.js';
import { findPairThreadId } from '../chat/chat.threads.js';
import { avatarUrlFor } from '../files/files.service.js';
import type {
  ClientCase,
  ClientCaseDetail,
  ClientDocument,
  ClientHome,
  ListClientCasesQuery,
  ListClientDocumentsQuery,
} from './client.schemas.js';

/**
 * Module 15c: the client's view of cases shared with them (plans/15-consultations.md).
 * Visible = linked to me + shared_with_client + not deleted + not blocked either way with the
 * advocate. Anything else → 404 (never 403, never a hint). Inside a visible case: every hearing,
 * notes with internal = false, fees only when fees_shared_with_client, documents with
 * access = 'client'. Responses are whitelists built field by field.
 */
const notFound = () => AppError.notFound('Case not found.');
const iso = (d: Date | string) => new Date(d).toISOString();

/** The visible-cases query for one client (the one place the rule is applied). */
const visibleCases = (executor: Executor, clientId: string) =>
  clientCasesQuery(executor, clientId).where(notBlockedSql(clientId, 'cases.advocate_id'));

const caseColumns = (executor: Executor, clientId: string) =>
  visibleCases(executor, clientId)
    .innerJoin('users as au', 'au.id', 'cases.advocate_id')
    .leftJoin('advocate_profiles as ap', 'ap.user_id', 'cases.advocate_id')
    .leftJoin('courts as ct', 'ct.id', 'cases.court_id')
    .select([
      'cases.id',
      'cases.title',
      'cases.case_no',
      'cases.cnr',
      'cases.case_type',
      'cases.stage',
      'cases.courtroom',
      'cases.judge',
      'cases.opponent',
      'cases.filed_on',
      'cases.next_hearing_on',
      'cases.disposed',
      'cases.created_at',
      'cases.advocate_id',
      'cases.fees_shared_with_client',
      'au.full_name as advocate_full_name',
      'ap.roll_name as advocate_roll_name',
      'au.avatar_file_id as advocate_avatar_file_id',
      'ct.id as court_id',
      'ct.name as court_name',
      'ct.district as court_district',
    ]);
type CaseRow = NonNullable<Awaited<ReturnType<ReturnType<typeof caseColumns>['executeTakeFirst']>>>;

const advocateName = (r: {
  advocate_full_name: string | null;
  advocate_roll_name: string | null;
}) => r.advocate_full_name ?? r.advocate_roll_name ?? 'Advocate';

async function toClientCase(r: CaseRow): Promise<ClientCase> {
  return {
    id: r.id,
    title: r.title,
    caseNo: r.case_no,
    cnr: r.cnr,
    caseType: r.case_type as ClientCase['caseType'],
    stage: r.stage,
    court: r.court_id
      ? { id: r.court_id, name: r.court_name!, district: r.court_district ?? null }
      : null,
    courtroom: r.courtroom,
    judge: r.judge,
    opponent: r.opponent,
    filedOn: r.filed_on,
    nextHearingOn: r.next_hearing_on,
    disposed: r.disposed,
    advocate: {
      id: r.advocate_id,
      name: advocateName(r),
      photoUrl: await avatarUrlFor(r.advocate_avatar_file_id),
    },
  };
}

function toClientDocument(d: {
  id: string;
  case_id: string | null;
  name: string;
  kind: string;
  folder: string;
  size_bytes: string | number | bigint;
  pages: number | null;
  file_id: string;
  created_at: Date | string;
}): ClientDocument {
  return {
    id: d.id,
    caseId: d.case_id!,
    name: d.name,
    kind: d.kind,
    folder: d.folder,
    sizeBytes: Number(d.size_bytes),
    pages: d.pages,
    fileId: d.file_id,
    createdAt: iso(d.created_at),
  };
}

async function visibleCase(clientId: string, caseId: string): Promise<CaseRow> {
  const row = await caseColumns(db, clientId).where('cases.id', '=', caseId).executeTakeFirst();
  if (!row) throw notFound();
  return row;
}

const isIso = (v: unknown) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** GET /v1/client/cases: newest first. */
export async function listCases(clientId: string, q: ListClientCasesQuery) {
  let query = caseColumns(db, clientId);
  if (q.status === 'active') query = query.where('cases.disposed', '=', false);
  if (q.status === 'disposed') query = query.where('cases.disposed', '=', true);
  if (q.cursor) {
    const [at, id] = decodeCursor(q.cursor, [isIso, isUuidValue]) as [string, string];
    query = query.where(
      sql<boolean>`(cases.created_at, cases.id) < (${at}::timestamptz, ${id}::uuid)`,
    );
  }
  const rows = await query
    .orderBy('cases.created_at', 'desc')
    .orderBy('cases.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: await Promise.all(page.map(toClientCase)),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([iso(last.created_at), last.id]) : null,
  };
}

/** GET /v1/client/cases/:id: the case with hearings, non-internal notes, fees if shared. */
export async function getCase(clientId: string, caseId: string): Promise<ClientCaseDetail> {
  const row = await visibleCase(clientId, caseId);
  const [hearings, notes, fees, docs] = await Promise.all([
    db
      .selectFrom('hearings')
      .select(['id', 'date', 'purpose', 'outcome', 'courtroom', 'item_no'])
      .where('case_id', '=', caseId)
      .orderBy('date', 'desc')
      .orderBy('id', 'desc')
      .execute(),
    db
      .selectFrom('case_notes as n')
      .leftJoin('users as u', 'u.id', 'n.author_id')
      .select(['n.id', 'n.body', 'n.created_at', 'u.full_name as author_name'])
      .where('n.case_id', '=', caseId)
      .where('n.internal', '=', false)
      .orderBy('n.created_at', 'desc')
      .orderBy('n.id', 'desc')
      .execute(),
    row.fees_shared_with_client
      ? db
          .selectFrom('fee_entries')
          .select(['date', 'label', 'amount_paise', 'received'])
          .where('case_id', '=', caseId)
          .orderBy('date', 'desc')
          .orderBy('id', 'desc')
          .execute()
      : Promise.resolve(null),
    db
      .selectFrom('documents')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('case_id', '=', caseId)
      .where('access', '=', 'client')
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow(),
  ]);
  const feeItems = fees?.map((f) => ({
    date: f.date,
    label: f.label,
    amountPaise: Number(f.amount_paise),
    received: f.received,
  }));
  return {
    ...(await toClientCase(row)),
    hearings: hearings.map((h) => ({
      id: h.id,
      date: h.date,
      purpose: h.purpose,
      outcome: h.outcome,
      courtroom: h.courtroom,
      itemNo: h.item_no,
    })),
    notes: notes.map((n) => ({
      id: n.id,
      body: decrypt(n.body),
      author: { name: n.author_name ?? advocateName(row) },
      createdAt: iso(n.created_at),
    })),
    fees: feeItems
      ? {
          items: feeItems,
          totalPaise: feeItems.reduce((s, f) => s + f.amountPaise, 0),
          receivedPaise: feeItems.reduce((s, f) => s + (f.received ? f.amountPaise : 0), 0),
        }
      : null,
    documentCount: Number(docs.n),
  };
}

/** Client documents (access = client) on visible cases, newest first; optionally one case. */
export async function listDocuments(clientId: string, q: ListClientDocumentsQuery) {
  if (q.caseId) await visibleCase(clientId, q.caseId);
  let query = db
    .selectFrom('documents as d')
    .select([
      'd.id',
      'd.case_id',
      'd.name',
      'd.kind',
      'd.folder',
      'd.size_bytes',
      'd.pages',
      'd.file_id',
      'd.created_at',
    ])
    .where('d.case_id', 'in', visibleCases(db, clientId).select('cases.id'))
    .where('d.access', '=', 'client')
    .where('d.deleted_at', 'is', null)
    .$if(q.caseId !== undefined, (qb) => qb.where('d.case_id', '=', q.caseId!));
  if (q.cursor) {
    const [at, id] = decodeCursor(q.cursor, [isIso, isUuidValue]) as [string, string];
    query = query.where(sql<boolean>`(d.created_at, d.id) < (${at}::timestamptz, ${id}::uuid)`);
  }
  const rows = await query
    .orderBy('d.created_at', 'desc')
    .orderBy('d.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toClientDocument),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([iso(last.created_at), last.id]) : null,
  };
}

/** GET /v1/client/home: next hearing, my advocates, shared documents, open requests. */
export async function home(clientId: string): Promise<ClientHome> {
  const next = await visibleCases(db, clientId)
    .innerJoin('hearings as h', 'h.case_id', 'cases.id')
    .leftJoin('courts as ct', 'ct.id', 'cases.court_id')
    .select([
      'cases.id as case_id',
      'cases.title',
      'h.date',
      'h.purpose',
      'h.courtroom',
      'ct.name as court_name',
    ])
    .where('h.date', '>=', todayIst())
    .where('h.outcome', 'is', null)
    .where('cases.disposed', '=', false)
    .orderBy('h.date')
    .orderBy('h.id')
    .executeTakeFirst();
  const advocates = await visibleCases(db, clientId)
    .innerJoin('users as au', 'au.id', 'cases.advocate_id')
    .leftJoin('advocate_profiles as ap', 'ap.user_id', 'cases.advocate_id')
    .select([
      'cases.advocate_id',
      'au.full_name as advocate_full_name',
      'ap.roll_name as advocate_roll_name',
      'au.avatar_file_id as advocate_avatar_file_id',
    ])
    .distinct()
    .execute();
  const docs = await listDocuments(clientId, { limit: 5 });
  const docCount = await db
    .selectFrom('documents')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('case_id', 'in', visibleCases(db, clientId).select('cases.id'))
    .where('access', '=', 'client')
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  const open = await db
    .selectFrom('consultation_requests')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('client_id', '=', clientId)
    .where('status', 'in', ['pending', 'proposed'])
    .executeTakeFirstOrThrow();
  return {
    nextHearing: next
      ? {
          caseId: next.case_id,
          caseTitle: next.title,
          date: next.date,
          purpose: next.purpose,
          courtroom: next.courtroom,
          court: next.court_name ? { name: next.court_name } : null,
          reachBy: null,
        }
      : null,
    advocates: await Promise.all(
      advocates.map(async (a) => ({
        id: a.advocate_id,
        name: advocateName(a),
        photoUrl: await avatarUrlFor(a.advocate_avatar_file_id),
        chatThreadId: await findPairThreadId(db, clientId, a.advocate_id),
      })),
    ),
    sharedDocuments: { count: Number(docCount.n), latest: docs.items },
    openRequests: Number(open.n),
  };
}

/**
 * DELETE /v1/client/cases/:id/link: the client leaves a case (link removed, audited). The case
 * stays with the advocate. Works on any case linked to me (shared or not); else 404.
 */
export async function leaveCase(
  caller: { userId: string; ip: string | null },
  caseId: string,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('cases')
      .select(['id', 'advocate_id'])
      .where('id', '=', caseId)
      .where('client_user_id', '=', caller.userId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    await trx
      .updateTable('cases')
      .set({ client_user_id: null, client_linked_at: null, client_link_consultation_id: null })
      .where('id', '=', caseId)
      .execute();
    await insertAudit(trx, {
      actorType: 'user',
      actorId: caller.userId,
      action: 'case.client_leave',
      targetType: 'case',
      targetId: caseId,
      ip: caller.ip,
      meta: { advocateId: row.advocate_id },
    });
  });
  publish(`user:${caller.userId}`, 'me:changed', { fields: ['counts'] });
}

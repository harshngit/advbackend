import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { isUniqueViolation } from '../auth/auth.errors.js';
import type { AdminActor } from '../enrolment/enrolment.service.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import type {
  AdminCourtRequestItem,
  AdminCourtRequestsQuery,
  ApproveCourtRequestBody,
  CourtRequestItem,
  CreateCourtRequestBody,
  MergeCourtRequestBody,
  MyCourtRequestsQuery,
  RejectCourtRequestBody,
} from './court-requests.schemas.js';
import { createCourtTx, guardCourtExists } from './courts.admin.service.js';
import { findActiveCourt, findCourtItemRows } from './courts.repo.js';
import type { CourtItem } from './courts.schemas.js';
import { toCourtItem } from './courts.service.js';

const requestNotFound = () => AppError.notFound('Court request not found.');

const rowsQuery = (executor: Executor) =>
  executor
    .selectFrom('court_requests as r')
    .innerJoin('users as u', 'u.id', 'r.user_id')
    .selectAll('r')
    .select(['u.full_name', 'u.role']);
type Row = Awaited<ReturnType<ReturnType<typeof rowsQuery>['execute']>>[number];

async function courtsOf(executor: Executor, rows: Row[]): Promise<Map<string, CourtItem>> {
  const ids = [...new Set(rows.map((r) => r.court_id).filter((id): id is string => id !== null))];
  return new Map(
    (await findCourtItemRows(executor, ids))
      .filter((c) => c.is_active)
      .map((c) => [c.id, toCourtItem(c)]),
  );
}

const iso = (d: Date | string) => new Date(d).toISOString();

function toItem(row: Row, courts: Map<string, CourtItem>): CourtRequestItem {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    district: row.district,
    city: row.city,
    note: row.note,
    status: row.status as CourtRequestItem['status'],
    court: row.court_id ? (courts.get(row.court_id) ?? null) : null,
    rejectReason: row.reject_reason,
    createdAt: iso(row.created_at),
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
  };
}

const toAdminItem = (row: Row, courts: Map<string, CourtItem>): AdminCourtRequestItem => ({
  ...toItem(row, courts),
  requestedBy: {
    id: row.user_id,
    name: row.full_name,
    role: row.role as AdminCourtRequestItem['requestedBy']['role'],
  },
  decidedBy: row.decided_by,
});

const isTime = (v: unknown) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

async function page(
  filter: { userId?: string; status?: string },
  q: { cursor?: string; limit: number },
) {
  let query = rowsQuery(db);
  if (filter.userId) query = query.where('r.user_id', '=', filter.userId);
  if (filter.status) query = query.where('r.status', '=', filter.status);
  if (q.cursor) {
    const [at, id] = decodeCursor(q.cursor, [isTime, isUuidValue]) as [string, string];
    query = query.where(
      sql<boolean>`(date_trunc('milliseconds', r.created_at), r.id) < (${at}::timestamptz, ${id}::uuid)`,
    );
  }
  const rows = await query
    .orderBy(sql`date_trunc('milliseconds', r.created_at)`, 'desc')
    .orderBy('r.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const items = rows.slice(0, q.limit);
  const last = items.at(-1);
  return {
    rows: items,
    courts: await courtsOf(db, items),
    nextCursor:
      rows.length > q.limit && last ? encodeCursor([iso(last.created_at), last.id]) : null,
  };
}

// --- The app ------------------------------------------------------------------------------------

/** POST /v1/court-requests (any signed-in user). */
export async function createRequest(
  userId: string,
  body: CreateCourtRequestBody,
): Promise<CourtRequestItem> {
  let id: string;
  try {
    ({ id } = await db
      .insertInto('court_requests')
      .values({
        user_id: userId,
        name: body.name,
        state: body.state,
        district: body.district ?? null,
        city: body.city ?? null,
        note: body.note ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow());
  } catch (err) {
    if (isUniqueViolation(err, 'court_requests_pending_key')) {
      throw AppError.conflict(
        'COURT_REQUEST_EXISTS',
        'You already asked for this court. We are checking it.',
      );
    }
    throw err;
  }
  await notifyAdmins('court_request.new', {
    data: { courtRequestId: id },
    context: { courtName: `${body.name}, ${body.state}` },
    dedupeKey: `court_request.new:${id}`,
  });
  const row = await rowsQuery(db).where('r.id', '=', id).executeTakeFirstOrThrow();
  return toItem(row, new Map());
}

/** GET /v1/court-requests/mine: newest first. */
export async function listMine(userId: string, q: MyCourtRequestsQuery) {
  const p = await page({ userId }, q);
  return { items: p.rows.map((r) => toItem(r, p.courts)), nextCursor: p.nextCursor };
}

// --- The admin console ---------------------------------------------------------------------------

/** GET /v1/admin/court-requests. */
export async function listForAdmin(q: AdminCourtRequestsQuery) {
  const p = await page({ status: q.status === 'all' ? undefined : q.status }, q);
  return { items: p.rows.map((r) => toAdminItem(r, p.courts)), nextCursor: p.nextCursor };
}

async function decide(
  id: string,
  actor: AdminActor,
  action: 'approve' | 'merge' | 'reject',
  run: (
    trx: Executor,
    request: Row,
  ) => Promise<{ status: string; court_id?: string; reject_reason?: string }>,
): Promise<AdminCourtRequestItem> {
  return db.transaction().execute(async (trx) => {
    const locked = await trx
      .selectFrom('court_requests')
      .select('id')
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw requestNotFound();
    const request = await rowsQuery(trx).where('r.id', '=', id).executeTakeFirstOrThrow();
    if (request.status !== 'pending') {
      throw AppError.conflict(
        'COURT_REQUEST_DECIDED',
        `This request is already ${request.status}.`,
        { status: request.status },
      );
    }
    const set = await run(trx, request);
    await trx
      .updateTable('court_requests')
      .set({ ...set, decided_by: actor.adminId, decided_at: new Date() })
      .where('id', '=', id)
      .execute();
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: `court_request.${action}`,
      targetType: 'court_request',
      targetId: id,
      ip: actor.ip,
      meta: {
        ...(set.court_id && { courtId: set.court_id }),
        ...(set.reject_reason && { reason: set.reject_reason }),
      },
    });
    const after = await rowsQuery(trx).where('r.id', '=', id).executeTakeFirstOrThrow();
    return toAdminItem(after, await courtsOf(trx, [after]));
  });
}

/** POST /v1/admin/court-requests/:id/approve: creates the court (409 COURT_EXISTS → merge instead). */
export const approve = (id: string, body: ApproveCourtRequestBody, actor: AdminActor) =>
  guardCourtExists(() =>
    decide(id, actor, 'approve', async (trx, r) => {
      const court = await createCourtTx(
        trx,
        { name: r.name, state: r.state, district: r.district, city: r.city, ...body },
        actor,
      );
      return { status: 'approved', court_id: court.id };
    }),
  );

/** POST /v1/admin/court-requests/:id/merge: the court was already listed. */
export const merge = (id: string, body: MergeCourtRequestBody, actor: AdminActor) =>
  decide(id, actor, 'merge', async (trx) => {
    if (!(await findActiveCourt(trx, body.courtId))) {
      throw AppError.validation([
        { location: 'body', path: 'courtId', message: 'Pick an active court.', code: 'custom' },
      ]);
    }
    return { status: 'merged', court_id: body.courtId };
  });

/** POST /v1/admin/court-requests/:id/reject. */
export const reject = (id: string, body: RejectCourtRequestBody, actor: AdminActor) =>
  decide(id, actor, 'reject', async () => ({ status: 'rejected', reject_reason: body.reason }));

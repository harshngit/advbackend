import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { addCalendarDays, todayIst } from '../../lib/istDate.js';
import { publish } from '../../realtime/publish.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { notify } from '../notifications/notify.js';
import { CAREERS } from './careers.config.js';
import * as repo from './careers.repo.js';
import type { AdminJobDetail, AdminJobsQuery } from './careers.schemas.js';
import { jobConflict, jobNotFound, toDetail } from './careers.service.js';

/**
 * Moderation of listings (moderator + super). Never applicants, notes or CVs: nothing here reads
 * them. Every full view and every decision is audited.
 */
export interface Actor {
  adminId: string;
  ip: string | null;
}
const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

async function openReports(jobId: string): Promise<number> {
  const row = await db
    .selectFrom('reports')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('target_type', '=', 'job')
    .where('target_id', '=', jobId)
    .where('status', '=', 'open')
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function detail(r: repo.JobRow): Promise<AdminJobDetail> {
  const {
    isMine: _m,
    myApplicationStatus: _s,
    applicantCount: _c,
    ...job
  } = await toDetail(r, null);
  return { ...job, rejectReason: r.reject_reason, openReports: await openReports(r.id) };
}

/** GET /v1/admin/careers/jobs: the review queue is oldest first, other lists newest first. */
export async function listForAdmin(q: AdminJobsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const queue = q.status === 'pending_review';
  const rows = await repo
    .jobsQuery(db, null)
    .where('j.status', '=', q.status)
    .where('j.deleted_at', 'is', null)
    .$if(c !== undefined, (qb) =>
      qb.where(
        queue
          ? sql<boolean>`(j.created_at, j.id) > (${c![0]}::timestamptz, ${c![1]}::uuid)`
          : sql<boolean>`(j.created_at, j.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`,
      ),
    )
    .orderBy('j.created_at', queue ? 'asc' : 'desc')
    .orderBy('j.id', queue ? 'asc' : 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map(detail)),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

async function load(id: string): Promise<AdminJobDetail> {
  const row = await repo.findJob(db, null, id);
  if (!row) throw jobNotFound();
  return detail(row);
}

const audit = (trx: Executor, actor: Actor, action: string, id: string, meta = {}) =>
  insertAudit(trx, {
    actorType: 'admin',
    actorId: actor.adminId,
    action,
    targetType: 'job',
    targetId: id,
    ip: actor.ip,
    meta,
  });

/** GET /v1/admin/careers/jobs/:id */
export async function viewJob(id: string, actor: Actor): Promise<AdminJobDetail> {
  const out = await load(id);
  await audit(db, actor, 'job.view', id);
  return out;
}

function tellPoster(
  event: 'job.approved' | 'job.rejected' | 'job.removed',
  posterId: string,
  jobId: string,
) {
  publish(`user:${posterId}`, 'jobs:updated', { jobId });
  return notify(event, { recipients: [posterId], data: { jobId } });
}

/** POST …/approve: live from now. Without a last date it stays open for 30 days. */
export async function approveJob(id: string, actor: Actor): Promise<AdminJobDetail> {
  const poster = await db.transaction().execute(async (trx) => {
    const job = await repo.lockJob(trx, id);
    if (!job) throw jobNotFound();
    if (job.status !== 'pending_review')
      throw jobConflict('This listing is not waiting for review.');
    const today = todayIst();
    const applyBy = job.apply_by as string | null;
    if (applyBy !== null && applyBy < today) {
      throw jobConflict(
        'The last date to apply has passed. Reject it so the poster can change it.',
      );
    }
    await trx
      .updateTable('jobs')
      .set({
        status: 'live',
        published_at: new Date(),
        reviewed_at: new Date(),
        reviewed_by: actor.adminId,
        reject_reason: null,
        apply_by: applyBy ?? addCalendarDays(today, CAREERS.defaultOpenDays),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await audit(trx, actor, 'job.approve', id);
    return job.posted_by;
  });
  await tellPoster('job.approved', poster, id);
  return load(id);
}

/** POST …/reject: the poster sees the reason in the app (never in the push) and can edit. */
export async function rejectJob(id: string, reason: string, actor: Actor): Promise<AdminJobDetail> {
  const poster = await db.transaction().execute(async (trx) => {
    const job = await repo.lockJob(trx, id);
    if (!job) throw jobNotFound();
    if (job.status !== 'pending_review')
      throw jobConflict('This listing is not waiting for review.');
    await trx
      .updateTable('jobs')
      .set({
        status: 'rejected',
        reject_reason: reason,
        reviewed_at: new Date(),
        reviewed_by: actor.adminId,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await audit(trx, actor, 'job.reject', id, { reason });
    return job.posted_by;
  });
  await tellPoster('job.rejected', poster, id);
  return load(id);
}

/**
 * Takes a listing down for good and closes its open reports. Used by the route below and by
 * resolving a report with `remove`. Returns the poster, or null when it was already removed / gone.
 */
export async function removeJobTx(
  trx: Executor,
  id: string,
  reason: string,
  actor: Actor,
): Promise<string | null> {
  const job = await repo.lockJob(trx, id);
  if (!job || job.closed_reason === 'removed') return null;
  await trx
    .updateTable('jobs')
    .set({
      status: 'closed',
      closed_at: new Date(),
      closed_reason: 'removed',
      reject_reason: reason,
      reviewed_by: actor.adminId,
      reviewed_at: new Date(),
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .execute();
  await trx
    .updateTable('reports')
    .set({
      status: 'actioned',
      resolved_by: actor.adminId,
      resolution: reason,
      resolved_at: new Date(),
      updated_at: new Date(),
    })
    .where('target_type', '=', 'job')
    .where('target_id', '=', id)
    .where('status', '=', 'open')
    .execute();
  await audit(trx, actor, 'job.remove', id, { reason });
  return job.posted_by;
}

export const tellRemoved = (posterId: string, jobId: string) =>
  tellPoster('job.removed', posterId, jobId);

/** POST …/remove */
export async function removeJob(id: string, reason: string, actor: Actor): Promise<AdminJobDetail> {
  await load(id);
  const poster = await db.transaction().execute((trx) => removeJobTx(trx, id, reason, actor));
  if (poster === null) throw jobConflict('This listing was already removed.');
  await tellRemoved(poster, id);
  return load(id);
}

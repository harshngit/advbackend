import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { decrypt } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import { removeJobTx, tellRemoved } from '../careers/careers.admin.js';
import { announceById, eraseMessage } from '../chat/chat.edit.js';
import {
  announceContentRemoved,
  removeContentTx,
  reportedComment,
  reportedPost,
  restoreContentTx,
} from '../feed/feed.service.js';
import { signedFile } from '../files/files.service.js';
import {
  announceRemoved,
  removeRequestTx,
  reportedRequest,
} from '../open-requests/open-requests.reports.js';
import { announceProxyRemoved, removeProxyTx, reportedProxy } from '../proxy/proxy.service.js';
import { releaseUnlessReported } from './reports.repo.js';
import {
  REPORT_TARGETS,
  type ListReportsQuery,
  type ReportDetail,
  type ResolveReportBody,
} from './reports.schemas.js';

/**
 * Moderation of user reports (moderator + super). A moderator sees only the reported item, never
 * the chat around it; every view and decision is audited (without the content).
 */
type Actor = { adminId: string; ip: string | null };
const notFound = () => AppError.notFound('Report not found.');
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

const reports = () =>
  db
    .selectFrom('reports as r')
    .innerJoin('users as u', 'u.id', 'r.reporter_id')
    .selectAll('r')
    .select(['u.full_name as reporter_name', sql<string>`r.created_at::text`.as('created_text')])
    .where('r.target_type', 'in', [...REPORT_TARGETS]);
type Row = Awaited<ReturnType<ReturnType<typeof reports>['executeTakeFirstOrThrow']>>;

const toReport = (r: Row) => ({
  id: r.id,
  targetType: r.target_type as (typeof REPORT_TARGETS)[number],
  targetId: r.target_id,
  reason: r.reason,
  note: r.note,
  status: r.status as 'open' | 'actioned' | 'dismissed',
  resolution: r.resolution,
  reporter: { id: r.reporter_id, name: r.reporter_name },
  createdAt: iso(r.created_at)!,
  resolvedAt: iso(r.resolved_at),
});

const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

/** GET /v1/admin/reports: newest first, without any content. */
export async function listReports(q: ListReportsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isTime, isUuidValue]) : undefined;
  const rows = await reports()
    .where('r.status', '=', q.status)
    .$if(q.targetType !== undefined, (qb) => qb.where('r.target_type', '=', q.targetType!))
    .$if(c !== undefined, (qb) =>
      qb.where(sql<boolean>`(r.created_at, r.id) < (${c![0]}::timestamptz, ${c![1]}::uuid)`),
    )
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(q.limit + 1)
    .execute();
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map(toReport),
    nextCursor: rows.length > q.limit && last ? encodeCursor([last.created_text, last.id]) : null,
  };
}

async function reportedMessage(r: Row): Promise<ReportDetail['message']> {
  const m = await db
    .selectFrom('messages as m')
    .innerJoin('chat_threads as t', 't.id', 'm.thread_id')
    .leftJoin('users as u', 'u.id', 'm.sender_id')
    .select([
      'm.id',
      'm.kind',
      'm.created_at',
      'm.edited_at',
      'm.deleted_at',
      't.kind as chat_kind',
    ])
    .select(['u.id as sender_id', 'u.full_name', 'u.role'])
    .where('m.id', '=', r.target_id)
    .executeTakeFirst();
  if (!m) return null;
  const text = r.evidence_body === null ? null : decrypt(r.evidence_body);
  const isLocation = m.kind === 'location';
  return {
    id: m.id,
    chatKind: m.chat_kind as 'direct',
    kind: m.kind as 'text',
    sender:
      m.sender_id === null
        ? null
        : { id: m.sender_id, name: m.full_name, role: m.role as 'client' | 'advocate' },
    body: isLocation ? null : text,
    location: isLocation && text ? (JSON.parse(text) as { lat: number; lng: number }) : null,
    file: r.evidence_file_id ? await signedFile(r.evidence_file_id) : null,
    sentAt: iso(m.created_at)!,
    editedAt: iso(m.edited_at),
    deletedAt: iso(m.deleted_at),
  };
}

async function reportedJob(id: string): Promise<ReportDetail['job']> {
  const j = await db
    .selectFrom('jobs as j')
    .innerJoin('users as u', 'u.id', 'j.posted_by')
    .select(['j.id', 'j.title', 'j.org_name', 'j.description', 'j.status', 'j.posted_by'])
    .select('u.full_name')
    .where('j.id', '=', id)
    .executeTakeFirst();
  if (!j) return null;
  return {
    id: j.id,
    title: j.title,
    orgName: j.org_name,
    description: j.description,
    status: j.status as 'live',
    poster: { id: j.posted_by, name: j.full_name },
  };
}

async function detail(id: string): Promise<ReportDetail> {
  const r = await reports().where('r.id', '=', id).executeTakeFirst();
  if (!r) throw notFound();
  const t = r.target_type;
  return {
    ...toReport(r),
    message: t === 'message' ? await reportedMessage(r) : null,
    job: t === 'job' ? await reportedJob(r.target_id) : null,
    openRequest: t === 'open_request' ? await reportedRequest(r.target_id) : null,
    proxyRequest: t === 'proxy_request' ? await reportedProxy(r.target_id) : null,
    post: t === 'post' ? await reportedPost(r.target_id) : null,
    comment: t === 'comment' ? await reportedComment(r.target_id) : null,
  };
}

/** GET /v1/admin/reports/:id (audited). */
export async function viewReport(id: string, actor: Actor): Promise<ReportDetail> {
  const out = await detail(id);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'report.view',
    targetType: 'report',
    targetId: id,
    ip: actor.ip,
    meta: { targetType: out.targetType, targetId: out.targetId },
  });
  return out;
}

/**
 * POST /v1/admin/reports/:id/resolve. `remove` takes the item down and closes every open report on
 * it; `dismiss` closes this one. Either way the kept copy goes.
 */
export async function resolveReport(
  id: string,
  body: ResolveReportBody,
  actor: Actor,
): Promise<ReportDetail> {
  const removed = await db.transaction().execute(async (trx) => {
    const r = await trx
      .selectFrom('reports')
      .selectAll()
      .where('id', '=', id)
      .where('target_type', 'in', [...REPORT_TARGETS])
      .forUpdate()
      .executeTakeFirst();
    if (!r) throw notFound();
    if (r.status !== 'open') {
      throw AppError.conflict('REPORT_ALREADY_RESOLVED', 'This report is already resolved.');
    }
    // Posts / comments: one decision closes every open report on it (hidden ones come back).
    const feedTarget = r.target_type === 'post' || r.target_type === 'comment';
    const closing =
      body.action === 'remove' || feedTarget
        ? await trx
            .selectFrom('reports')
            .select(['id', 'evidence_file_id'])
            .where('target_type', '=', r.target_type)
            .where('target_id', '=', r.target_id)
            .where('status', '=', 'open')
            .execute()
        : [r];
    await trx
      .updateTable('reports')
      .set({
        status: body.action === 'remove' ? 'actioned' : 'dismissed',
        resolved_by: actor.adminId,
        resolution: body.note || body.action,
        resolved_at: new Date(),
        updated_at: new Date(),
        evidence_body: null,
        evidence_file_id: null,
      })
      .where(
        'id',
        'in',
        closing.map((c) => c.id),
      )
      .execute();
    let threadId: string | null = null;
    let poster: string | null = null;
    let request: Awaited<ReturnType<typeof removeRequestTx>> = null;
    let proxy: Awaited<ReturnType<typeof removeProxyTx>> = null;
    let content: Awaited<ReturnType<typeof removeContentTx>> = null;
    if (feedTarget) {
      const type = r.target_type as 'post' | 'comment';
      if (body.action === 'remove') content = await removeContentTx(trx, type, r.target_id, actor);
      else await restoreContentTx(trx, type, r.target_id, actor);
    } else if (body.action === 'remove' && r.target_type === 'proxy_request') {
      proxy = await removeProxyTx(trx, r.target_id);
    } else if (body.action === 'remove' && r.target_type === 'open_request') {
      request = await removeRequestTx(trx, r.target_id, body.note || 'Reported by users.', actor);
    } else if (body.action === 'remove' && r.target_type === 'job') {
      poster = await removeJobTx(trx, r.target_id, body.note || 'Reported by users.', actor);
    } else if (body.action === 'remove') {
      const m = await trx
        .selectFrom('messages')
        .select(['id', 'thread_id', 'file_id'])
        .where('id', '=', r.target_id)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (m) {
        await eraseMessage(trx, m, null);
        threadId = m.thread_id;
      }
    }
    for (const c of closing) {
      if (c.evidence_file_id) await releaseUnlessReported(trx, c.evidence_file_id);
    }
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      action: `report.${body.action}`,
      targetType: 'report',
      targetId: id,
      ip: actor.ip,
      meta: { targetType: r.target_type, targetId: r.target_id, reports: closing.length },
    });
    return { threadId, poster, request, proxy, content, targetId: r.target_id };
  });
  if (removed.content) await announceContentRemoved(removed.content);
  if (removed.proxy) await announceProxyRemoved(removed.proxy);
  if (removed.request) await announceRemoved(removed.request);
  if (removed.threadId) await announceById(removed.threadId, removed.targetId);
  if (removed.poster) await tellRemoved(removed.poster, removed.targetId);
  return detail(id);
}

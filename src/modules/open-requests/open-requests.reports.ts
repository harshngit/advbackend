import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { enforce } from '../../lib/rateLimit.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { insertReport } from '../reports/reports.repo.js';
import { getForAdvocate } from './open-requests.advocate.js';
import { requestChanged } from './open-requests.client.js';
import { announceRefunds, refundTx } from './open-requests.refunds.js';
import * as repo from './open-requests.repo.js';
import type { ReportRequestBody } from './open-requests.schemas.js';

/** Reports on open client requests (fake, spam…), moderated in the existing report queue. */
export const REPORTS_PER_DAY = 20;

/** POST /v1/open-requests/:id/report: an advocate who can see it, or accepted it. */
export async function reportRequest(me: string, id: string, b: ReportRequestBody) {
  await getForAdvocate(me, id);
  await enforce(
    `open-req-report:${me}`,
    REPORTS_PER_DAY,
    24 * 3600,
    'Too many reports today. Please try again tomorrow.',
  );
  const out = await insertReport(db, {
    reporterId: me,
    targetType: 'open_request',
    targetId: id,
    reason: b.reason,
    note: b.note ?? null,
  });
  if (out.created) {
    await notifyAdmins('open_request.reported', {
      data: { reportId: out.id, requestId: id },
      dedupeKey: `open_request.reported:${out.id}`,
    });
  }
  return { reportId: out.id, created: out.created };
}

/** For the admin report view: the request as it is now (never who saw or hid it). */
export async function reportedRequest(id: string) {
  const r = await db
    .selectFrom('open_requests as r')
    .innerJoin('users as u', 'u.id', 'r.client_id')
    .select(['r.id', 'r.matter_type', 'r.description', 'r.area_text', 'r.status', 'r.accept_count'])
    .select(['r.client_id', 'u.full_name'])
    .where('r.id', '=', id)
    .executeTakeFirst();
  if (!r) return null;
  return {
    id: r.id,
    matterType: r.matter_type,
    description: r.description,
    areaText: r.area_text,
    status: r.status as 'open',
    acceptCount: r.accept_count,
    client: { id: r.client_id, name: r.full_name },
  };
}

/**
 * Removed as fake / spam (resolving a report with `remove`): gone from every list, everyone who
 * accepted gets their credits back, open reports on it closed. Audited. Returns what to announce.
 */
export async function removeRequestTx(
  trx: Executor,
  id: string,
  reason: string,
  actor: { adminId: string; ip: string | null },
) {
  const r = await repo.lockRequest(trx, id);
  if (!r) return null;
  if (r.status !== 'removed') {
    await trx
      .updateTable('open_requests')
      .set({
        status: 'removed',
        ended_at: r.ended_at ?? new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
  }
  const refunded = await refundTx(trx, r, 'removed');
  await trx
    .updateTable('reports')
    .set({
      status: 'actioned',
      resolved_by: actor.adminId,
      resolution: reason,
      resolved_at: new Date(),
      updated_at: new Date(),
    })
    .where('target_type', '=', 'open_request')
    .where('target_id', '=', id)
    .where('status', '=', 'open')
    .execute();
  await insertAudit(trx, {
    actorType: 'admin',
    actorId: actor.adminId,
    action: 'open_request.remove',
    targetType: 'open_request',
    targetId: id,
    ip: actor.ip,
    meta: { reason, refunded: refunded.length },
  });
  return { id, clientId: r.client_id, refunded };
}

export async function announceRemoved(out: { id: string; clientId: string; refunded: string[] }) {
  await announceRefunds(out.id, out.refunded);
  await requestChanged(out.id, out.clientId, 'removed');
}

export const cannotReportOwn = () =>
  AppError.businessRule('CANNOT_REPORT_OWN', "You can't report your own request.");

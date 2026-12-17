import type { Request, Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS, purgeMode } from '../../jobs/jobs.js';
import { AppError } from '../../lib/errors.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { sendList, sendResource } from '../../lib/http.js';
import { pushProvider } from '../../lib/providers/index.js';
import { requireAdmin } from '../../middleware/adminAuth.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { ListQuery, ReadBody } from './notifications.schemas.js';
import { deliverEvent } from './notify.js';

/**
 * Admin (super only, mounted in admin.routes.ts):
 *   GET  /v1/admin/jobs                  last run of every background job + its report
 *   POST /v1/admin/notifications/test    sends a test push to one app user (audited)
 */
export const testPushBody = z.object({ userId: z.string().uuid() }).strict();
export type TestPushBody = z.infer<typeof testPushBody>;

export const jobView = z.object({
  name: z.string(),
  description: z.string(),
  schedule: z.string(),
  enabled: z.boolean(),
  destructive: z.boolean(),
  lastStartedAt: z.string().datetime().nullable(),
  lastFinishedAt: z.string().datetime().nullable(),
  lastStatus: z.string().nullable(),
  lastReport: z.record(z.unknown()).nullable(),
  lastError: z.string().nullable(),
  runs: z.number().int(),
});
export const jobsResponse = z.object({
  purgeMode: z.enum(['report', 'delete']),
  pushProvider: z.enum(['log', 'fcm']),
  items: z.array(jobView),
});

export const testPushResponse = z.object({
  notificationId: z.string().uuid(),
  provider: z.enum(['log', 'fcm']),
  deliveries: z.array(
    z.object({
      id: z.string().uuid(),
      status: z.string(),
      target: z.string().nullable(),
      error: z.string().nullable(),
    }),
  ),
});

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export async function listJobs(_req: Request, res: Response) {
  const rows = await db.selectFrom('job_runs').selectAll().execute();
  const byName = new Map(rows.map((r) => [r.name, r]));
  const describe = [
    {
      name: 'reminders',
      description: 'Send due reminders (expires >1 h old)',
      schedule: 'every 30 s',
      enabled: true,
      destructive: false,
    },
    ...PERIODIC_JOBS.map((j) => ({
      name: j.name,
      description: j.description,
      schedule:
        j.schedule.kind === 'daily'
          ? `daily ${j.schedule.at} IST`
          : j.schedule.kind === 'weekly'
            ? `weekly ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][j.schedule.day]} ${j.schedule.at} IST`
            : `hourly at :${String(j.schedule.minute).padStart(2, '0')} UTC`,
      enabled: j.enabled,
      destructive: j.destructive,
    })),
  ];
  sendResource(res, {
    purgeMode: purgeMode(),
    pushProvider: pushProvider().name,
    items: describe.map((j) => {
      const r = byName.get(j.name);
      return {
        ...j,
        lastStartedAt: iso(r?.last_started_at ?? null),
        lastFinishedAt: iso(r?.last_finished_at ?? null),
        lastStatus: r?.last_status ?? null,
        lastReport: (r?.last_report ?? null) as Record<string, unknown> | null,
        lastError: r?.last_error ?? null,
        runs: r?.runs ?? 0,
      };
    }),
  });
}

export async function testPush(
  req: Request<Record<string, string>, unknown, TestPushBody>,
  res: Response,
) {
  const admin = requireAdmin(req as Request);
  const user = await db
    .selectFrom('users')
    .select(['id', 'status'])
    .where('id', '=', req.body.userId)
    .executeTakeFirst();
  if (!user || user.status === 'deleted') throw AppError.notFound('User not found.');

  // A new row every time (no dedupe key), so the test can be repeated.
  const [result] = await deliverEvent('system.test', {
    recipients: [user.id],
    data: { userId: user.id },
  });
  if (!result?.notificationId) throw new Error('test notification was not created');
  const deliveries = await db
    .selectFrom('notification_deliveries')
    .select(['id', 'status', 'target_masked', 'error'])
    .where('notification_id', '=', result.notificationId)
    .execute();
  await insertAudit(db, {
    actorType: 'admin',
    actorId: admin.adminId,
    ip: req.ip ?? null,
    action: 'notification.test',
    targetType: 'user',
    targetId: user.id,
    meta: { notificationId: result.notificationId, devices: deliveries.length },
  });
  sendResource(
    res,
    {
      notificationId: result.notificationId,
      provider: pushProvider().name,
      deliveries: deliveries.map((d) => ({
        id: d.id,
        status: d.status,
        target: d.target_masked,
        error: d.error,
      })),
    },
    201,
  );
}

// ---------------------------------------------------------------------------------------------
// Admin's own notifications (any admin role; each admin sees only their own rows)

export const adminNotificationItem = z.object({
  id: z.string().uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  data: z.record(z.unknown()),
  readAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export async function listAdminNotifications(req: Request, res: Response) {
  const admin = requireAdmin(req);
  const query = req.query as unknown as ListQuery;
  const beforeId = query.cursor
    ? (decodeCursor(query.cursor, [isUuidValue])[0] as string)
    : undefined;
  let q = db
    .selectFrom('admin_notifications')
    .select(['id', 'type', 'title', 'body', 'data', 'read_at', 'created_at'])
    .where('admin_id', '=', admin.adminId);
  if (query.unread) q = q.where('read_at', 'is', null);
  if (beforeId) q = q.where('id', '<', beforeId);
  const rows = await q
    .orderBy('id', 'desc')
    .limit(query.limit + 1)
    .execute();
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  sendList(
    res,
    page.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      body: r.body,
      data: (r.data ?? {}) as Record<string, unknown>,
      readAt: iso(r.read_at),
      createdAt: iso(r.created_at)!,
    })),
    rows.length > query.limit && last ? encodeCursor([last.id]) : null,
  );
}

export async function adminUnreadCount(req: Request, res: Response) {
  const admin = requireAdmin(req);
  const row = await db
    .selectFrom('admin_notifications')
    .select(sql<string>`count(*)`.as('n'))
    .where('admin_id', '=', admin.adminId)
    .where('read_at', 'is', null)
    .executeTakeFirstOrThrow();
  sendResource(res, { count: Number(row.n) });
}

export async function markAdminRead(
  req: Request<Record<string, string>, unknown, ReadBody>,
  res: Response,
) {
  const admin = requireAdmin(req as Request);
  let q = db
    .updateTable('admin_notifications')
    .set({ read_at: new Date(), updated_at: new Date() })
    .where('admin_id', '=', admin.adminId)
    .where('read_at', 'is', null);
  if (!req.body.all) q = q.where('id', 'in', req.body.ids ?? []);
  const result = await q.executeTakeFirst();
  sendResource(res, { updated: Number(result.numUpdatedRows) });
}

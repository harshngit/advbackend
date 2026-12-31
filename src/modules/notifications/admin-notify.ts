import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import type { AdminRole } from '../../lib/jwt.js';
import { logger } from '../../lib/logger.js';

/**
 * Admin notifications: an in-app list in the admin console (admins have no app and no push
 * tokens; email comes later). Same ideas as notify(): a catalog, a dedupe key per admin, ids-only
 * data, never throws.
 *
 * Recipients = every ACTIVE admin holding one of the event's roles at the moment it is sent, so a
 * disabled admin gets nothing new and a new admin only sees notifications created after their
 * account exists.
 */
export interface AdminEventSpec {
  roles: readonly AdminRole[];
  /** false = defined for a later module; notifyAdmins() does nothing yet. */
  enabled: boolean;
  text: (ctx: Record<string, string | null | undefined>) => { title: string; body: string | null };
}

export const ADMIN_NOTIFICATION_EVENTS = {
  'verification.submitted': {
    roles: ['verifier', 'super'],
    enabled: true,
    // Only the advocate's name; everything else is opened from the queue.
    text: (c) => ({ title: 'New verification waiting for review', body: c.advocateName ?? null }),
  },
  'verification.overdue': {
    roles: ['verifier', 'super'],
    enabled: true,
    text: (c) => ({
      title: 'Verification waiting more than 24 hours',
      body: c.advocateName ?? null,
    }),
  },
  'court_request.new': {
    roles: ['super', 'moderator'],
    enabled: true,
    text: (c) => ({ title: 'New court request', body: c.courtName ?? null }),
  },
  // content.* and premium.*: later modules (catalog only, disabled until they exist).
  'sos.false_alert': {
    roles: ['super', 'moderator'],
    enabled: true,
    // Only the incident code; details are opened from GET /v1/admin/sos/:id.
    text: (c) => ({ title: 'SOS reported as a false alert', body: c.code ?? null }),
  },
  'sos.unanswered': {
    roles: ['super', 'moderator'],
    enabled: true,
    text: (c) => ({ title: 'Category A SOS unanswered for 10 minutes', body: c.code ?? null }),
  },
  'content.reported': {
    roles: ['super', 'moderator'],
    enabled: true,
    text: () => ({ title: 'Content reported', body: null }),
  },
  // Legal news (GNews import): one alert per reason and UTC day.
  'legal_news.quota': {
    roles: ['super'],
    enabled: true,
    text: () => ({
      title: 'GNews daily quota reached: news import paused until 00:00 UTC',
      body: null,
    }),
  },
  'legal_news.invalid_key': {
    roles: ['super'],
    enabled: true,
    text: () => ({ title: 'GNews API key invalid: news import stopped', body: null }),
  },
  'legal_news.verify_email': {
    roles: ['super'],
    enabled: true,
    text: () => ({ title: 'Verify the GNews account email: news import stopped', body: null }),
  },
  'legal_news.no_content': {
    roles: ['super', 'moderator'],
    enabled: true,
    text: () => ({ title: 'GNews plan gives no full content', body: null }),
  },
  'job.reported': {
    roles: ['super', 'moderator'],
    enabled: true,
    text: () => ({ title: 'Job listing reported', body: null }),
  },
  'open_request.reported': {
    roles: ['super', 'moderator'],
    enabled: true,
    text: () => ({ title: 'Client request reported', body: null }),
  },
  // Module 18d: new feed video uploads refused for low disk (once a day).
  'storage.video_low_disk': {
    roles: ['super'],
    enabled: true,
    text: (c) => ({
      title: 'Feed video uploads paused: server disk is low',
      body: c.freeGb ? `${c.freeGb} GB free` : null,
    }),
  },
  // SOS message videos refused for low disk (once a day). Text, audio and photos still work.
  'storage.sos_video_low_disk': {
    roles: ['super'],
    enabled: true,
    text: (c) => ({
      title: 'SOS video uploads paused: server disk is low',
      body: c.freeGb ? `${c.freeGb} GB free` : null,
    }),
  },
  // Module 17: court data daily budget at 80 % / 100 % (once a day each).
  'court_data.budget': {
    roles: ['super'],
    enabled: true,
    text: (c) => ({
      title:
        c.level === '100'
          ? 'Court data: daily budget reached, paid calls paused until midnight'
          : 'Court data: 80% of the daily budget used',
      body: c.cap ? `Daily cap ${c.cap}` : null,
    }),
  },
  // Website contact form: ids only, never the sender's message, phone or email.
  'contact.new': {
    roles: ['super', 'moderator'],
    enabled: true,
    text: () => ({ title: 'New website contact message', body: null }),
  },
  'premium.payment_issue': {
    roles: ['super'],
    enabled: false,
    text: () => ({ title: 'Premium payment issue', body: null }),
  },
} as const satisfies Record<string, AdminEventSpec>;

export type AdminNotificationEvent = keyof typeof ADMIN_NOTIFICATION_EVENTS;

/** Called with each new row (the realtime gateway plugs in here: room admin:<id>). */
type AdminCreatedListener = (n: {
  adminId: string;
  notificationId: string;
  type: string;
  title: string;
  body: string | null;
  data: Record<string, unknown>;
}) => void;
const listeners: AdminCreatedListener[] = [];
export function onAdminNotificationCreated(listener: AdminCreatedListener): void {
  listeners.push(listener);
}

/** Throws on database errors (jobs record them); use notifyAdmins() from request handlers. */
export async function deliverAdminEvent(
  event: AdminNotificationEvent,
  options: {
    data?: Record<string, string | number | null>;
    context?: Record<string, string | null | undefined>;
    /** Same key → one row per admin (e.g. `verification.overdue:<submissionId>`). */
    dedupeKey?: string;
  } = {},
): Promise<number> {
  const spec: AdminEventSpec = ADMIN_NOTIFICATION_EVENTS[event];
  if (!spec.enabled) return 0;
  const text = spec.text(options.context ?? {});
  const data = options.data ?? {};
  const rows = await sql<{ id: string; admin_id: string }>`
    INSERT INTO admin_notifications (admin_id, type, title, body, data, dedupe_key)
    SELECT a.id, ${event}, ${text.title}, ${text.body}, ${JSON.stringify(data)}::jsonb,
           ${options.dedupeKey ?? null}
      FROM admin_users a
     WHERE a.status = 'active'
       AND a.roles && ${sql.val([...spec.roles])}::text[]
    ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id, admin_id`.execute(db);
  for (const r of rows.rows) {
    for (const listener of listeners) {
      try {
        listener({
          adminId: r.admin_id,
          notificationId: r.id,
          type: event,
          title: text.title,
          body: text.body,
          data,
        });
      } catch (err) {
        logger.warn({ err }, 'admin notification listener failed');
      }
    }
  }
  logger.info({ event, admins: rows.rows.length, ids: data }, 'admin notification');
  return rows.rows.length;
}

/** Never throws. */
export async function notifyAdmins(
  event: AdminNotificationEvent,
  options: Parameters<typeof deliverAdminEvent>[1] = {},
): Promise<number> {
  try {
    return await deliverAdminEvent(event, options);
  } catch (err) {
    logger.error({ err, event }, 'admin notify failed');
    return 0;
  }
}

export const OVERDUE_AFTER_HOURS = 24;

/**
 * Hourly job: submissions waiting for a decision (submitted / in review) for more than 24 hours →
 * `verification.overdue`, once per submission (dedupe key), not every hour.
 */
export async function runVerificationOverdue(): Promise<{ overdue: number; notified: number }> {
  const waiting = await db
    .selectFrom('verification_submissions as v')
    .innerJoin('users as u', 'u.id', 'v.advocate_id')
    .select(['v.id', 'u.full_name'])
    .where('v.status', 'in', ['submitted', 'in_review'])
    .where('v.submitted_at', '<', sql<Date>`now() - make_interval(hours => ${OVERDUE_AFTER_HOURS})`)
    .orderBy('v.submitted_at')
    .limit(500)
    .execute();
  let notified = 0;
  for (const s of waiting) {
    notified += await deliverAdminEvent('verification.overdue', {
      data: { submissionId: s.id },
      context: { advocateName: s.full_name },
      dedupeKey: `verification.overdue:${s.id}`,
    });
  }
  return { overdue: waiting.length, notified };
}

/** Enrolment hook: an advocate submitted → verifiers + supers. */
export async function notifyVerificationSubmitted(advocateId: string, submissionId: string) {
  const user = await db
    .selectFrom('users')
    .select('full_name')
    .where('id', '=', advocateId)
    .executeTakeFirst()
    .catch(() => undefined);
  return notifyAdmins('verification.submitted', {
    data: { submissionId },
    context: { advocateName: user?.full_name ?? null },
    dedupeKey: `verification.submitted:${submissionId}`,
  });
}

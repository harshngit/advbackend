import { sql } from 'kysely';
import { db } from '../db/kysely.js';
import { istDateOf } from '../lib/istDate.js';
import { logger } from '../lib/logger.js';
import type {
  NotificationEvent,
  NotifyContext,
  NotifyData,
} from '../modules/notifications/notify.catalog.js';
import { deliverEvent } from '../modules/notifications/notify.js';

/**
 * Reminder runner tick, every 30 s (plans/09-notifications.md §2):
 *   1. pending reminders more than 1 hour overdue → `expired` (the first run clears the whole
 *      stored backlog, so nothing old is ever sent);
 *   2. claim up to 200 due rows (FOR UPDATE SKIP LOCKED + a 2-minute lease);
 *   3. re-check the source (hearing open, case live, event / calc still there) → else `cancelled`;
 *   4. notify() with dedupeKey `reminder:<id>` → `sent`; on error retry after 1 / 5 min, `failed`
 *      after 3 attempts.
 */
export const REMINDER_EXPIRE_AFTER_MIN = 60;
export const MAX_REMINDER_ATTEMPTS = 3;
const RETRY_DELAYS_MIN = [1, 5];
const LEASE_SEC = 120;
const BATCH = 200;

interface DueReminder {
  id: string;
  user_id: string;
  source_type: string;
  source_id: string;
  type: string;
  data: Record<string, unknown>;
  attempts: number;
}

export interface RemindersReport {
  expired: number;
  claimed: number;
  sent: number;
  cancelled: number;
  retried: number;
  failed: number;
}

interface Built {
  data: NotifyData;
  context: NotifyContext;
}

const istTime = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);

/** Current data for the reminder, or null when its source is gone / closed (→ cancelled). */
async function build(r: DueReminder): Promise<Built | null> {
  if (r.source_type === 'hearing') {
    const h = await db
      .selectFrom('hearings as h')
      .innerJoin('cases as c', 'c.id', 'h.case_id')
      .leftJoin('courts as ct', 'ct.id', 'c.court_id')
      .select([
        'h.id',
        'h.date',
        'h.outcome',
        'c.id as case_id',
        'c.title',
        'c.deleted_at',
        'c.disposed',
        'c.advocate_id',
        'ct.name as court_name',
      ])
      .where('h.id', '=', r.source_id)
      .executeTakeFirst();
    if (!h || h.outcome !== null || h.deleted_at !== null || h.disposed) return null;
    if (h.advocate_id !== r.user_id) return null;
    return {
      data: {
        caseId: h.case_id,
        hearingId: h.id,
        date: h.date,
        slot: typeof r.data.slot === 'string' ? r.data.slot : null,
      },
      context: { caseTitle: h.title, courtName: h.court_name },
    };
  }
  if (r.source_type === 'diary_event') {
    const e = await db
      .selectFrom('diary_events as e')
      .leftJoin('cases as c', 'c.id', 'e.case_id')
      .select([
        'e.id',
        'e.title',
        'e.kind',
        'e.starts_at',
        'e.case_id',
        'e.advocate_id',
        'c.title as case_title',
        'c.deleted_at as case_deleted_at',
      ])
      .where('e.id', '=', r.source_id)
      .executeTakeFirst();
    if (!e || (e.case_id !== null && e.case_deleted_at !== null)) return null;
    if (e.advocate_id !== r.user_id) return null;
    const startsAt = new Date(e.starts_at);
    return {
      data: {
        eventId: e.id,
        caseId: e.case_id,
        kind: e.kind,
        date: istDateOf(startsAt),
        startsAt: startsAt.toISOString(),
        // A lead's follow-up (Module 12) opens the lead; a note's reminder (Module 13) the note.
        ...(r.type === 'lead.follow_up' && typeof r.data.leadId === 'string'
          ? { leadId: r.data.leadId }
          : {}),
        ...(r.type === 'note.reminder' && typeof r.data.noteId === 'string'
          ? { noteId: r.data.noteId }
          : {}),
      },
      context: { eventTitle: e.title, caseTitle: e.case_title, time: istTime(startsAt) },
    };
  }
  if (r.source_type === 'limitation_calc') {
    const l = await db
      .selectFrom('limitation_calcs as l')
      .leftJoin('cases as c', 'c.id', 'l.case_id')
      .select([
        'l.id',
        'l.title',
        'l.last_date',
        'l.case_id',
        'l.advocate_id',
        'c.title as case_title',
        'c.deleted_at as case_deleted_at',
      ])
      .where('l.id', '=', r.source_id)
      .executeTakeFirst();
    if (!l || (l.case_id !== null && l.case_deleted_at !== null)) return null;
    if (l.advocate_id !== r.user_id) return null;
    return {
      data: {
        calcId: l.id,
        caseId: l.case_id,
        lastDate: l.last_date,
        daysBefore: typeof r.data.daysBefore === 'number' ? r.data.daysBefore : null,
      },
      context: { calcTitle: l.title, caseTitle: l.case_title },
    };
  }
  if (r.source_type === 'consultation') {
    // Module 15b: the client's reminder for a booked consultation.
    const c = await db
      .selectFrom('consultation_requests')
      .select(['id', 'status', 'starts_at', 'client_id'])
      .where('id', '=', r.source_id)
      .executeTakeFirst();
    if (!c || c.status !== 'accepted' || !c.starts_at || c.client_id !== r.user_id) return null;
    const startsAt = new Date(c.starts_at);
    if (startsAt.getTime() <= Date.now()) return null;
    return {
      data: {
        consultationId: c.id,
        startsAt: startsAt.toISOString(),
        slot: typeof r.data.slot === 'string' ? r.data.slot : null,
      },
      context: { time: istTime(startsAt) },
    };
  }
  // lead / note: their modules aren't built yet.
  return null;
}

async function setStatus(id: string, values: Record<string, unknown>) {
  await db
    .updateTable('reminders')
    .set({ ...values, updated_at: new Date() })
    .where('id', '=', id)
    .where('status', '=', 'pending')
    .execute();
}

export async function expireOldReminders(): Promise<number> {
  const result = await sql`
    UPDATE reminders SET status = 'expired', next_attempt_at = NULL, updated_at = now()
     WHERE status = 'pending'
       AND fire_at < now() - make_interval(mins => ${REMINDER_EXPIRE_AFTER_MIN})`.execute(db);
  return Number(result.numAffectedRows ?? 0);
}

async function claimDue(limit: number): Promise<DueReminder[]> {
  const result = await sql<DueReminder>`
    UPDATE reminders r
       SET next_attempt_at = now() + make_interval(secs => ${LEASE_SEC}),
           attempts = r.attempts + 1,
           updated_at = now()
     WHERE r.id IN (
       SELECT id FROM reminders
        WHERE status = 'pending'
          AND fire_at <= now()
          AND (next_attempt_at IS NULL OR next_attempt_at <= now())
        ORDER BY fire_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING r.id, r.user_id, r.source_type, r.source_id, r.type, r.data, r.attempts`.execute(db);
  return result.rows;
}

export async function runRemindersTick(): Promise<RemindersReport> {
  const report: RemindersReport = {
    expired: await expireOldReminders(),
    claimed: 0,
    sent: 0,
    cancelled: 0,
    retried: 0,
    failed: 0,
  };
  const due = await claimDue(BATCH);
  report.claimed = due.length;

  for (const r of due) {
    try {
      const built = await build(r);
      if (!built) {
        await setStatus(r.id, { status: 'cancelled', next_attempt_at: null });
        report.cancelled += 1;
        continue;
      }
      await deliverEvent(r.type as NotificationEvent, {
        recipients: [r.user_id],
        data: built.data,
        context: built.context,
        dedupeKey: `reminder:${r.id}`,
      });
      await setStatus(r.id, { status: 'sent', sent_at: new Date(), next_attempt_at: null });
      report.sent += 1;
    } catch (err) {
      const message = (err as Error).message?.slice(0, 300) ?? 'error';
      if (r.attempts >= MAX_REMINDER_ATTEMPTS) {
        await setStatus(r.id, { status: 'failed', last_error: message, next_attempt_at: null });
        report.failed += 1;
      } else {
        const mins = RETRY_DELAYS_MIN[r.attempts - 1] ?? 15;
        await setStatus(r.id, {
          last_error: message,
          next_attempt_at: sql`now() + make_interval(mins => ${mins})`,
        });
        report.retried += 1;
      }
      logger.warn({ err, reminderId: r.id, attempts: r.attempts }, 'reminder send failed');
    }
  }
  if (report.expired || report.claimed) logger.info(report, 'reminders tick');
  return report;
}

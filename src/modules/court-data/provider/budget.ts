import { sql } from 'kysely';
import { db } from '../../../db/kysely.js';
import { addCalendarDays, istMidnight, todayIst } from '../../../lib/istDate.js';
import { logger } from '../../../lib/logger.js';
import { notifyAdmins } from '../../notifications/admin-notify.js';
import { courtSettings } from '../settings.js';

/**
 * Daily ₹ cap for paid eCourtsIndia calls (India day). The price is RESERVED before the call and
 * settled after: kept when charged, refunded when not (4xx/5xx/524, aiAnalysis null, failed bulk
 * refresh). Jobs may use at most `jobSharePct` of the day; user taps can use the rest.
 * committed = reserved (in flight) + charged. All updates are single atomic statements.
 */
export type Trigger = 'user' | 'job' | 'admin';

export interface Reservation {
  day: string;
  paise: number;
  trigger: Trigger;
}

/** When today's cap resets: next India midnight, UTC ISO. */
export const budgetResetsAt = (day = todayIst()) =>
  istMidnight(addCalendarDays(day, 1)).toISOString();

async function ensureDay(day: string) {
  await db
    .insertInto('court_data_spend_days')
    .values({ day })
    .onConflict((oc) => oc.column('day').doNothing())
    .execute();
}

/** Reserves `paise` for today; false = the cap (or the job share) would be passed. */
export async function reserve(paise: number, trigger: Trigger): Promise<Reservation | null> {
  const day = todayIst();
  if (paise <= 0) return { day, paise: 0, trigger };
  const s = await courtSettings();
  const cap = s.dailyBudgetPaise;
  const jobCap = Math.floor((cap * s.jobSharePct) / 100);
  await ensureDay(day);
  const isJob = trigger === 'job';
  let q = db
    .updateTable('court_data_spend_days')
    .set({
      committed_paise: sql`committed_paise + ${paise}`,
      job_committed_paise: isJob ? sql`job_committed_paise + ${paise}` : sql`job_committed_paise`,
      calls: sql`calls + 1`,
      updated_at: new Date(),
    })
    .where('day', '=', day)
    .where(sql<boolean>`committed_paise + ${paise}::bigint <= ${cap}::bigint`);
  if (isJob) q = q.where(sql<boolean>`job_committed_paise + ${paise}::bigint <= ${jobCap}::bigint`);
  const row = await q.returning(['committed_paise']).executeTakeFirst();
  if (!row) {
    await db
      .updateTable('court_data_spend_days')
      .set({ refused_calls: sql`refused_calls + 1` })
      .where('day', '=', day)
      .execute();
    // A tap refused at the full cap = 100 %. A job refused at its share is not an alert.
    if (!isJob) await alertOnce(day, 100, cap);
    return null;
  }
  const committed = Number(row.committed_paise);
  if (cap > 0 && committed >= cap) await alertOnce(day, 100, cap);
  else if (cap > 0 && committed * 100 >= cap * 80) await alertOnce(day, 80, cap);
  return { day, paise, trigger };
}

/**
 * After the call. charged → keep (adjusted to the real price, e.g. provisions per section);
 * not charged → give the reservation back.
 */
export async function settle(r: Reservation, charged: boolean, actualPaise = r.paise) {
  if (r.paise === 0 && (!charged || actualPaise === 0)) return;
  const keep = charged ? actualPaise : 0;
  const delta = keep - r.paise;
  const isJob = r.trigger === 'job';
  await db
    .updateTable('court_data_spend_days')
    .set({
      committed_paise: sql`greatest(0, committed_paise + ${delta})`,
      job_committed_paise: isJob
        ? sql`greatest(0, job_committed_paise + ${delta})`
        : sql`job_committed_paise`,
      charged_paise: sql`charged_paise + ${keep}`,
      charged_calls: charged ? sql`charged_calls + 1` : sql`charged_calls`,
      updated_at: new Date(),
    })
    .where('day', '=', r.day)
    .execute();
}

/** A charge given back later (bulk refresh FAILED + refunded by the provider). */
export async function refundLater(day: string, paise: number, trigger: Trigger) {
  if (paise <= 0) return;
  await db
    .updateTable('court_data_spend_days')
    .set({
      committed_paise: sql`greatest(0, committed_paise - ${paise})`,
      job_committed_paise:
        trigger === 'job'
          ? sql`greatest(0, job_committed_paise - ${paise})`
          : sql`job_committed_paise`,
      charged_paise: sql`greatest(0, charged_paise - ${paise})`,
      updated_at: new Date(),
    })
    .where('day', '=', day)
    .execute();
}

/** 80 % / 100 % admin notification, once per day each (the flag is set atomically). */
async function alertOnce(day: string, level: 80 | 100, cap: number) {
  const col = level === 80 ? 'alerted_80_at' : 'alerted_100_at';
  const won = await db
    .updateTable('court_data_spend_days')
    .set({ [col]: new Date() })
    .where('day', '=', day)
    .where(col, 'is', null)
    .returning('day')
    .executeTakeFirst();
  if (!won) return;
  logger.warn({ day, level }, 'court data budget alert');
  await notifyAdmins('court_data.budget', {
    context: { level: String(level), cap: `₹${(cap / 100).toFixed(2)}` },
    data: { day, level },
  });
}

/** Today's numbers (usage dashboard / errors). */
export async function budgetToday() {
  const day = todayIst();
  const s = await courtSettings();
  const r = await db
    .selectFrom('court_data_spend_days')
    .selectAll()
    .where('day', '=', day)
    .executeTakeFirst();
  const committed = Number(r?.committed_paise ?? 0);
  return {
    day,
    capPaise: s.dailyBudgetPaise,
    jobSharePct: s.jobSharePct,
    jobCapPaise: Math.floor((s.dailyBudgetPaise * s.jobSharePct) / 100),
    committedPaise: committed,
    jobCommittedPaise: Number(r?.job_committed_paise ?? 0),
    chargedPaise: Number(r?.charged_paise ?? 0),
    leftPaise: Math.max(0, s.dailyBudgetPaise - committed),
    calls: r?.calls ?? 0,
    chargedCalls: r?.charged_calls ?? 0,
    refusedCalls: r?.refused_calls ?? 0,
    alerted80At: r?.alerted_80_at ? new Date(r.alerted_80_at).toISOString() : null,
    alerted100At: r?.alerted_100_at ? new Date(r.alerted_100_at).toISOString() : null,
    resetsAt: budgetResetsAt(day),
  };
}

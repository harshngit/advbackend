import {
  DIARY_MAX_OFFSET_MIN,
  HEARING_REMINDERS,
  LIMITATION_DAYS_BEFORE,
  LIMITATION_REMIND_TIME_IST,
} from '../../config/reminders.js';
import { addCalendarDays, istDateTimeToUtc } from '../../lib/istDate.js';
import type { Executor } from '../auth/auth.repo.js';
import { cancelReminders, setReminders } from './reminders.service.js';

/**
 * Who owns which reminders, and when they fire (plans/07-diary.md §3). Each `sync*` function
 * reads the current state and makes the reminders match it, so every caller (hearing write, case
 * delete / restore / dispose, diary event write) can just call it.
 */

/** Fire times for an open hearing on `date` (19:00 IST the day before, 08:00 IST on the day). */
export function hearingReminderTimes(date: string) {
  return HEARING_REMINDERS.map((r) => ({
    fireAt: istDateTimeToUtc(addCalendarDays(date, r.dayOffset), r.timeIst),
    slot: r.slot,
  }));
}

/** Fire times for a diary event: startsAt minus each offset (minutes). */
export function eventReminderTimes(startsAt: Date, offsetsMin: number[]) {
  return offsetsMin
    .filter((m) => Number.isInteger(m) && m >= 0 && m <= DIARY_MAX_OFFSET_MIN)
    .map((m) => ({ fireAt: new Date(startsAt.getTime() - m * 60_000), offsetMin: m }));
}

async function syncHearingRows(
  trx: Executor,
  rows: {
    id: string;
    date: string;
    outcome: string | null;
    case_id: string;
    advocate_id: string;
    deleted_at: Date | null;
    disposed: boolean;
  }[],
) {
  for (const h of rows) {
    if (h.outcome !== null || h.deleted_at !== null || h.disposed) {
      await cancelReminders(trx, 'hearing', h.id);
      continue;
    }
    await setReminders(trx, {
      userId: h.advocate_id,
      sourceType: 'hearing',
      sourceId: h.id,
      type: 'hearing.reminder',
      reminders: hearingReminderTimes(h.date).map((t) => ({
        fireAt: t.fireAt,
        data: { caseId: h.case_id, hearingId: h.id, date: h.date, slot: t.slot },
      })),
    });
  }
}

const hearingQuery = (trx: Executor) =>
  trx
    .selectFrom('hearings as h')
    .innerJoin('cases as c', 'c.id', 'h.case_id')
    .select([
      'h.id',
      'h.date',
      'h.outcome',
      'h.case_id',
      'c.advocate_id',
      'c.deleted_at',
      'c.disposed',
    ]);

/** One hearing: reminders if open (no outcome) on a live, not-disposed case; else cancelled. */
export async function syncHearingReminders(trx: Executor, hearingId: string): Promise<void> {
  const row = await hearingQuery(trx).where('h.id', '=', hearingId).executeTakeFirst();
  if (!row) {
    await cancelReminders(trx, 'hearing', hearingId);
    return;
  }
  await syncHearingRows(trx, [row]);
}

async function syncEventRows(
  trx: Executor,
  rows: {
    id: string;
    advocate_id: string;
    case_id: string | null;
    starts_at: Date;
    remind_before_min: number[];
    case_deleted_at: Date | null;
    follow_up_lead_id?: string | null;
    reminder_note_id?: string | null;
  }[],
) {
  for (const e of rows) {
    if (e.case_id !== null && e.case_deleted_at !== null) {
      await cancelReminders(trx, 'diary_event', e.id);
      continue;
    }
    await setReminders(trx, {
      userId: e.advocate_id,
      sourceType: 'diary_event',
      sourceId: e.id,
      type: e.follow_up_lead_id
        ? 'lead.follow_up'
        : e.reminder_note_id
          ? 'note.reminder'
          : 'diary.reminder',
      reminders: eventReminderTimes(new Date(e.starts_at), e.remind_before_min).map((t) => ({
        fireAt: t.fireAt,
        data: e.follow_up_lead_id
          ? { leadId: e.follow_up_lead_id, eventId: e.id, offsetMin: t.offsetMin }
          : e.reminder_note_id
            ? { noteId: e.reminder_note_id, eventId: e.id, offsetMin: t.offsetMin }
            : { eventId: e.id, caseId: e.case_id, offsetMin: t.offsetMin },
      })),
    });
  }
}

const eventQuery = (trx: Executor) =>
  trx
    .selectFrom('diary_events as e')
    .leftJoin('cases as c', 'c.id', 'e.case_id')
    .select([
      'e.id',
      'e.advocate_id',
      'e.case_id',
      'e.starts_at',
      'e.remind_before_min',
      'c.deleted_at as case_deleted_at',
    ])
    // A lead's follow-up event pushes lead.follow_up (decided 16 Dec, architecture §3.1).
    .select((eb) =>
      eb
        .selectFrom('leads as ld')
        .select('ld.id')
        .whereRef('ld.follow_up_event_id', '=', 'e.id')
        .where('ld.deleted_at', 'is', null)
        .limit(1)
        .as('follow_up_lead_id'),
    )
    // A note's reminder event pushes note.reminder (Module 13, same rule).
    .select((eb) =>
      eb
        .selectFrom('notes as nt')
        .select('nt.id')
        .whereRef('nt.reminder_event_id', '=', 'e.id')
        .where('nt.deleted_at', 'is', null)
        .limit(1)
        .as('reminder_note_id'),
    )
    .where('e.kind', 'in', ['appointment', 'reminder']);

/** One diary event: reminders at startsAt − each offset, unless its case is deleted. */
export async function syncEventReminders(trx: Executor, eventId: string): Promise<void> {
  const row = await eventQuery(trx).where('e.id', '=', eventId).executeTakeFirst();
  if (!row) {
    await cancelReminders(trx, 'diary_event', eventId);
    return;
  }
  await syncEventRows(trx, [row]);
}

/** Fire times for a saved limitation calculation: 15 / 7 / 2 days before, 09:00 IST. */
export function limitationReminderTimes(lastDate: string) {
  return LIMITATION_DAYS_BEFORE.map((d) => ({
    fireAt: istDateTimeToUtc(addCalendarDays(lastDate, -d), LIMITATION_REMIND_TIME_IST),
    daysBefore: d,
  }));
}

const calcQuery = (trx: Executor) =>
  trx
    .selectFrom('limitation_calcs as l')
    .leftJoin('cases as c', 'c.id', 'l.case_id')
    .select([
      'l.id',
      'l.advocate_id',
      'l.case_id',
      'l.last_date',
      'c.deleted_at as case_deleted_at',
    ]);

async function syncCalcRows(
  trx: Executor,
  rows: {
    id: string;
    advocate_id: string;
    case_id: string | null;
    last_date: string;
    case_deleted_at: Date | null;
  }[],
) {
  for (const l of rows) {
    if (l.case_id !== null && l.case_deleted_at !== null) {
      await cancelReminders(trx, 'limitation_calc', l.id);
      continue;
    }
    await setReminders(trx, {
      userId: l.advocate_id,
      sourceType: 'limitation_calc',
      sourceId: l.id,
      type: 'limitation.reminder',
      reminders: limitationReminderTimes(l.last_date).map((t) => ({
        fireAt: t.fireAt,
        data: { calcId: l.id, caseId: l.case_id, lastDate: l.last_date, daysBefore: t.daysBefore },
      })),
    });
  }
}

/** One saved calculation: reminders before its last date, unless its case is deleted. */
export async function syncCalcReminders(trx: Executor, calcId: string): Promise<void> {
  const row = await calcQuery(trx).where('l.id', '=', calcId).executeTakeFirst();
  if (!row) {
    await cancelReminders(trx, 'limitation_calc', calcId);
    return;
  }
  await syncCalcRows(trx, [row]);
}

/** Everything that hangs off a case (after delete / restore). */
export async function syncCaseReminders(trx: Executor, caseId: string): Promise<void> {
  const hearings = await hearingQuery(trx).where('h.case_id', '=', caseId).execute();
  await syncHearingRows(trx, hearings);
  const events = await eventQuery(trx).where('e.case_id', '=', caseId).execute();
  await syncEventRows(trx, events);
  const calcs = await calcQuery(trx).where('l.case_id', '=', caseId).execute();
  await syncCalcRows(trx, calcs);
}

/** Only the hearings of a case (dispose / un-dispose: personal appointments are kept). */
export async function syncCaseHearingReminders(trx: Executor, caseId: string): Promise<void> {
  const hearings = await hearingQuery(trx).where('h.case_id', '=', caseId).execute();
  await syncHearingRows(trx, hearings);
}

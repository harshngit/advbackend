import { DIARY_DEFAULT_OFFSETS } from '../../config/reminders.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { addCalendarDays, istDateOf, istMidnight, todayIst } from '../../lib/istDate.js';
import { assertOwnLiveCase, findOwnLiveCase } from '../cases/case-access.js';
import { bodyFieldError, caseNotFound, iso } from '../cases/cases.errors.js';
import * as courtsRepo from '../courts/courts.repo.js';
import { courtTier } from '../courts/courts.service.js';
import { cancelReminders } from '../reminders/reminders.service.js';
import { syncLeadFromEvent } from '../leads/leads.repo.js';
import { syncNoteFromEvent } from '../my-notes/notes.repo.js';
import { syncEventReminders } from '../reminders/reminders.sync.js';
import * as repo from './diary.repo.js';
import type {
  CreateEventBody,
  DiaryEvent,
  DiaryItem,
  DiaryKind,
  DiaryQuery,
  DiaryToday,
  EventKind,
  PatchEventBody,
} from './diary.schemas.js';

/**
 * The Digital Diary (spec-v1 §8.2): a merged read of hearings + diary_events (appointments,
 * reminders) + court holidays (plans/00-architecture.md §3.9). Hearings are never copied into
 * diary_events; they are all-day items because hearings have a date but no time.
 */

const eventNotFound = () => AppError.notFound('Diary entry not found.');

// --- Serializers ------------------------------------------------------------------------------

function hearingStatus(date: string, outcome: string | null, today: string) {
  if (outcome !== null) return 'done' as const;
  if (date < today) return 'overdue' as const;
  if (date === today) return 'today' as const;
  return 'upcoming' as const;
}

function toHearingItem(row: repo.DiaryHearingRow, today: string): DiaryItem {
  return {
    kind: 'hearing',
    id: row.id,
    date: row.date,
    startsAt: istMidnight(row.date).toISOString(),
    allDay: true,
    endDate: null,
    title: row.case_title,
    durationMin: null,
    place: null,
    note: null,
    case: { id: row.case_id, title: row.case_title, caseNo: row.case_no },
    hearing: {
      purpose: row.purpose,
      courtroom: row.courtroom ?? row.case_courtroom,
      itemNo: row.item_no,
      outcome: row.outcome,
      status: hearingStatus(row.date, row.outcome, today),
      court: row.court_id && row.court_name ? { id: row.court_id, name: row.court_name } : null,
      board: null,
    },
    event: null,
    holiday: null,
  };
}

function toEventItem(row: repo.DiaryEventRow): DiaryItem {
  const startsAt = new Date(row.starts_at);
  return {
    kind: row.kind as EventKind,
    id: row.id,
    date: istDateOf(startsAt),
    startsAt: startsAt.toISOString(),
    allDay: false,
    endDate: null,
    title: row.title,
    durationMin: row.duration_min,
    place: row.place,
    note: row.note,
    case:
      row.case_id && row.case_title !== null
        ? { id: row.case_id, title: row.case_title, caseNo: row.case_no }
        : null,
    hearing: null,
    event: {
      remindBeforeMin: row.remind_before_min,
      limitationCalcId: row.limitation_calc_id,
      leadId: row.lead_id,
      noteId: row.note_id,
    },
    holiday: null,
  };
}

export function toDiaryEvent(row: repo.DiaryEventRow): DiaryEvent {
  return {
    id: row.id,
    kind: row.kind as EventKind,
    title: row.title,
    startsAt: new Date(row.starts_at).toISOString(),
    durationMin: row.duration_min,
    place: row.place,
    note: row.note,
    case:
      row.case_id && row.case_title !== null
        ? { id: row.case_id, title: row.case_title, caseNo: row.case_no }
        : null,
    remindBeforeMin: row.remind_before_min,
    limitationCalcId: row.limitation_calc_id,
    leadId: row.lead_id,
    noteId: row.note_id,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

type Court = { id: string; name: string };

function holidayScope(row: courtsRepo.HolidayRow) {
  if (row.court_id) return 'court' as const;
  if (row.state) return 'state' as const;
  return 'national' as const;
}

function toHolidayItem(row: courtsRepo.HolidayRow, courts: Court[]): DiaryItem {
  const date = String(row.date);
  return {
    kind: 'holiday',
    id: row.id,
    date,
    startsAt: istMidnight(date).toISOString(),
    allDay: true,
    endDate: row.end_date ? String(row.end_date) : null,
    title: row.name,
    durationMin: null,
    place: null,
    note: null,
    case: null,
    hearing: null,
    event: null,
    holiday: {
      holidayKind: row.kind as 'holiday' | 'vacation',
      scope: holidayScope(row),
      state: row.state,
      appliesTo: row.applies_to as 'all' | 'high_court' | 'subordinate',
      filingOpen: row.filing_open,
      courts,
    },
  };
}

const KIND_ORDER: Record<DiaryKind, number> = {
  holiday: 0,
  hearing: 1,
  appointment: 2,
  reminder: 2,
};

/** startsAt ascending; all-day items sit at IST midnight, so they lead their day. */
function compareItems(a: DiaryItem, b: DiaryItem): number {
  if (a.startsAt !== b.startsAt) return a.startsAt < b.startsAt ? -1 : 1;
  if (KIND_ORDER[a.kind] !== KIND_ORDER[b.kind]) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// --- Reads ------------------------------------------------------------------------------------

/**
 * Holidays for "my courts" (primary court + courts of open cases), each listed once with the
 * courts it applies to. No courts → national rows only.
 */
async function holidaysFor(advocateId: string, from: string, to: string): Promise<DiaryItem[]> {
  const courts = await repo.myCourts(db, advocateId);
  if (courts.length === 0) {
    const rows = await courtsRepo.listHolidays(db, from, to, {});
    return rows.map((r) => toHolidayItem(r, []));
  }
  const byId = new Map<string, { row: courtsRepo.HolidayRow; courts: Court[] }>();
  for (const court of courts) {
    const rows = await courtsRepo.listHolidays(db, from, to, {
      court: { id: court.id, state: court.state, tier: courtTier(court.kind) },
    });
    for (const row of rows) {
      const entry = byId.get(row.id) ?? { row, courts: [] };
      entry.courts.push({ id: court.id, name: court.name });
      byId.set(row.id, entry);
    }
  }
  return [...byId.values()].map((e) => toHolidayItem(e.row, e.courts));
}

async function eventsIn(
  advocateId: string,
  from: string,
  to: string,
  kinds: string[],
  caseId?: string,
) {
  const rows = await repo.listEventsInRange(db, {
    advocateId,
    fromUtc: istMidnight(from),
    toUtc: istMidnight(addCalendarDays(to, 1)),
    kinds,
    caseId,
  });
  return rows.map(toEventItem);
}

/** GET /v1/diary. */
export async function getDiary(
  advocateId: string,
  query: DiaryQuery,
): Promise<{ items: DiaryItem[]; nextCursor: null }> {
  const kinds = new Set<DiaryKind>(query.kind ?? ['hearing', 'appointment', 'reminder', 'holiday']);
  if (query.caseId && !(await findOwnLiveCase(db, advocateId, query.caseId))) {
    throw caseNotFound();
  }
  const today = todayIst();
  const items: DiaryItem[] = [];
  if (kinds.has('hearing')) {
    const rows = await repo.listHearingsInRange(db, {
      advocateId,
      from: query.from,
      to: query.to,
      caseId: query.caseId,
    });
    items.push(...rows.map((r) => toHearingItem(r, today)));
  }
  const eventKinds = (['appointment', 'reminder'] as const).filter((k) => kinds.has(k));
  if (eventKinds.length > 0) {
    items.push(...(await eventsIn(advocateId, query.from, query.to, eventKinds, query.caseId)));
  }
  // A case's own view has no holidays.
  if (kinds.has('holiday') && !query.caseId) {
    items.push(...(await holidaysFor(advocateId, query.from, query.to)));
  }
  return { items: items.sort(compareItems), nextCursor: null };
}

/** GET /v1/diary/today: the Home screen (spec-v1 §8.2). */
export async function getToday(advocateId: string): Promise<DiaryToday> {
  const date = todayIst();
  const hearingRows = await repo.listHearingsInRange(db, { advocateId, from: date, to: date });
  const hearings = hearingRows.map((r) => toHearingItem(r, date));
  hearings.sort((a, b) => {
    const ca = a.hearing?.court?.name ?? '￿';
    const cb = b.hearing?.court?.name ?? '￿';
    if (ca !== cb) return ca < cb ? -1 : 1;
    const ia = a.hearing?.itemNo ?? Number.MAX_SAFE_INTEGER;
    const ib = b.hearing?.itemNo ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a.id < b.id ? -1 : 1;
  });
  const events = await eventsIn(advocateId, date, date, ['appointment', 'reminder']);
  const holidays = (await holidaysFor(advocateId, date, date)).sort(compareItems);
  return { date, hearings, events, holidays };
}

// --- Events -----------------------------------------------------------------------------------

async function loadEvent(advocateId: string, id: string): Promise<DiaryEvent> {
  const row = await repo.findOwnEvent(db, advocateId, id);
  if (!row) throw eventNotFound();
  return toDiaryEvent(row);
}

/** GET /v1/diary/events/:id. */
export const getEvent = loadEvent;

/** POST /v1/diary/events. Reminders default per kind (reminder [0], appointment [60]). */
export async function createEvent(advocateId: string, input: CreateEventBody): Promise<DiaryEvent> {
  const id = await db.transaction().execute(async (trx) => {
    if (input.caseId) await assertOwnLiveCase(trx, advocateId, input.caseId);
    const eventId = await repo.insertEvent(trx, {
      advocate_id: advocateId,
      kind: input.kind,
      title: input.title,
      starts_at: new Date(input.startsAt),
      duration_min: input.kind === 'reminder' ? null : (input.durationMin ?? null),
      place: input.place ?? null,
      note: input.note ?? null,
      case_id: input.caseId ?? null,
      remind_before_min: [...(input.remindBeforeMin ?? DIARY_DEFAULT_OFFSETS[input.kind])],
    });
    await syncEventReminders(trx, eventId);
    return eventId;
  });
  return loadEvent(advocateId, id);
}

/** PATCH /v1/diary/events/:id. A new time or offsets moves the reminders. */
export async function updateEvent(
  advocateId: string,
  id: string,
  patch: PatchEventBody,
): Promise<DiaryEvent> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findOwnEvent(trx, advocateId, id, { forUpdate: true });
    if (!row) throw eventNotFound();
    if (row.kind === 'reminder' && patch.durationMin != null) {
      throw bodyFieldError('durationMin', 'A reminder has no duration.');
    }
    if (patch.caseId) await assertOwnLiveCase(trx, advocateId, patch.caseId);
    await repo.updateEvent(trx, id, {
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.startsAt !== undefined && { starts_at: new Date(patch.startsAt) }),
      ...(patch.durationMin !== undefined && { duration_min: patch.durationMin }),
      ...(patch.place !== undefined && { place: patch.place }),
      ...(patch.note !== undefined && { note: patch.note }),
      ...(patch.caseId !== undefined && { case_id: patch.caseId }),
      ...(patch.remindBeforeMin !== undefined && { remind_before_min: patch.remindBeforeMin }),
    });
    await syncEventReminders(trx, id);
    // A lead's consultation / follow-up (Module 12) and a note's reminder (Module 13) keep their
    // time in step.
    if (patch.startsAt !== undefined) {
      await syncLeadFromEvent(trx, id, new Date(patch.startsAt));
      await syncNoteFromEvent(trx, id, new Date(patch.startsAt));
    }
  });
  return loadEvent(advocateId, id);
}

/** DELETE /v1/diary/events/:id: hard delete, reminders cancelled. */
export async function deleteEvent(advocateId: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findOwnEvent(trx, advocateId, id, { forUpdate: true });
    if (!row) throw eventNotFound();
    await cancelReminders(trx, 'diary_event', id);
    await syncLeadFromEvent(trx, id, null);
    await syncNoteFromEvent(trx, id, null);
    await repo.deleteEvent(trx, id);
  });
}

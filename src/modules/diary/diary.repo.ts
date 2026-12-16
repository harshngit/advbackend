import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

/** Hearings of the advocate's non-deleted cases (disposed included) with date in [from, to]. */
export async function listHearingsInRange(
  db: Executor,
  f: { advocateId: string; from: string; to: string; caseId?: string },
) {
  let q = db
    .selectFrom('hearings as h')
    .innerJoin('cases as c', 'c.id', 'h.case_id')
    .leftJoin('courts as ct', 'ct.id', 'c.court_id')
    .select([
      'h.id',
      'h.date',
      'h.purpose',
      'h.courtroom',
      'h.item_no',
      'h.outcome',
      'c.id as case_id',
      'c.title as case_title',
      'c.case_no',
      'c.courtroom as case_courtroom',
      'ct.id as court_id',
      'ct.name as court_name',
    ])
    .where('c.advocate_id', '=', f.advocateId)
    .where('c.deleted_at', 'is', null)
    .where('h.date', '>=', f.from)
    .where('h.date', '<=', f.to);
  if (f.caseId) q = q.where('c.id', '=', f.caseId);
  return q.orderBy('h.date').orderBy('h.id').execute();
}
export type DiaryHearingRow = Awaited<ReturnType<typeof listHearingsInRange>>[number];

const eventColumns = [
  'e.id',
  'e.kind',
  'e.title',
  'e.starts_at',
  'e.duration_min',
  'e.place',
  'e.note',
  'e.case_id',
  'e.remind_before_min',
  'e.created_at',
  'e.updated_at',
  'c.title as case_title',
  'c.case_no',
] as const;

const eventQuery = (db: Executor, advocateId: string) =>
  db
    .selectFrom('diary_events as e')
    .leftJoin('cases as c', 'c.id', 'e.case_id')
    .select(eventColumns)
    // The saved limitation calculation this entry was created for (Module 8), if any.
    .select((eb) =>
      eb
        .selectFrom('limitation_calcs as l')
        .select('l.id')
        .whereRef('l.diary_event_id', '=', 'e.id')
        .limit(1)
        .as('limitation_calc_id'),
    )
    // The lead this entry belongs to (Module 12: consultation appointment or follow-up), if any.
    .select((eb) =>
      eb
        .selectFrom('leads as ld')
        .select('ld.id')
        .where((w) =>
          w.or([
            w('ld.diary_event_id', '=', w.ref('e.id')),
            w('ld.follow_up_event_id', '=', w.ref('e.id')),
          ]),
        )
        .where('ld.deleted_at', 'is', null)
        .limit(1)
        .as('lead_id'),
    )
    // The note this reminder belongs to (Module 13), if any.
    .select((eb) =>
      eb
        .selectFrom('notes as nt')
        .select('nt.id')
        .whereRef('nt.reminder_event_id', '=', 'e.id')
        .where('nt.deleted_at', 'is', null)
        .limit(1)
        .as('note_id'),
    )
    .where('e.advocate_id', '=', advocateId)
    .where('e.kind', 'in', ['appointment', 'reminder'])
    // An event linked to a deleted case is hidden with it.
    .where((eb) => eb.or([eb('e.case_id', 'is', null), eb('c.deleted_at', 'is', null)]));

/** Appointments / reminders starting in [fromUtc, toUtc). */
export async function listEventsInRange(
  db: Executor,
  f: { advocateId: string; fromUtc: Date; toUtc: Date; caseId?: string; kinds: string[] },
) {
  if (f.kinds.length === 0) return [];
  let q = eventQuery(db, f.advocateId)
    .where('e.starts_at', '>=', f.fromUtc)
    .where('e.starts_at', '<', f.toUtc)
    .where('e.kind', 'in', f.kinds);
  if (f.caseId) q = q.where('e.case_id', '=', f.caseId);
  return q.orderBy('e.starts_at').orderBy('e.id').execute();
}
export type DiaryEventRow = Awaited<ReturnType<typeof listEventsInRange>>[number];

export async function findOwnEvent(
  db: Executor,
  advocateId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<DiaryEventRow | undefined> {
  let q = eventQuery(db, advocateId).where('e.id', '=', id);
  if (options.forUpdate) q = q.forUpdate('e');
  return q.executeTakeFirst();
}

export async function insertEvent(
  db: Executor,
  values: {
    advocate_id: string;
    kind: string;
    title: string;
    starts_at: Date;
    duration_min: number | null;
    place: string | null;
    note: string | null;
    case_id: string | null;
    remind_before_min: number[];
  },
): Promise<string> {
  const row = await db
    .insertInto('diary_events')
    .values(values)
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export type EventUpdate = Partial<{
  title: string;
  starts_at: Date;
  duration_min: number | null;
  place: string | null;
  note: string | null;
  case_id: string | null;
  remind_before_min: number[];
}>;

export async function updateEvent(db: Executor, id: string, set: EventUpdate): Promise<void> {
  await db
    .updateTable('diary_events')
    .set({ ...set, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
}

export async function deleteEvent(db: Executor, id: string): Promise<void> {
  await db.deleteFrom('diary_events').where('id', '=', id).execute();
}

/**
 * "My courts" for the diary's holidays: the advocate's primary court + courts of open cases
 * (not deleted, not disposed). Active courts only.
 */
export async function myCourts(db: Executor, advocateId: string) {
  return db
    .selectFrom('courts')
    .select(['id', 'name', 'kind', 'state'])
    .where('is_active', '=', true)
    .where((eb) =>
      eb.or([
        eb(
          'id',
          'in',
          eb
            .selectFrom('advocate_profiles')
            .select('primary_court_id')
            .where('user_id', '=', advocateId)
            .where('primary_court_id', 'is not', null)
            .$narrowType<{ primary_court_id: string }>(),
        ),
        eb(
          'id',
          'in',
          eb
            .selectFrom('cases')
            .select('court_id')
            .where('advocate_id', '=', advocateId)
            .where('deleted_at', 'is', null)
            .where('disposed', '=', false)
            .where('court_id', 'is not', null)
            .$narrowType<{ court_id: string }>(),
        ),
      ]),
    )
    .orderBy('name')
    .execute();
}

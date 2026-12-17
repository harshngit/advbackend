/**
 * Reminder times and limits (plans/07-diary.md §2). Times are India time (IST, UTC+05:30).
 *
 * Hearings have a date but no time, so v1 §11's "evening before and 1 h before" becomes
 * 19:00 IST the evening before + 08:00 IST on the day (decided 15 Dec).
 * The same two times are hard-coded in the backfill of db/migrations/008_reminders.sql; a test
 * checks that they match.
 */
export const HEARING_REMINDERS = [
  { slot: 'evening_before', dayOffset: -1, timeIst: '19:00' },
  { slot: 'morning_of', dayOffset: 0, timeIst: '08:00' },
] as const;

/** Diary events (appointments, reminders): the user picks up to 3 offsets before startsAt. */
export const DIARY_MAX_OFFSETS = 3;
export const DIARY_MAX_OFFSET_MIN = 10_080; // 7 days
export const DIARY_DEFAULT_OFFSETS = { reminder: [0], appointment: [60] } as const;

/** Limitation (spec-v1 §8.3): reminders 15, 7 and 2 days before the last date, at 09:00 IST. */
export const LIMITATION_DAYS_BEFORE = [15, 7, 2] as const;
export const LIMITATION_REMIND_TIME_IST = '09:00';
/** The diary entry for a saved calculation sits at 10:00 IST on the last date. */
export const LIMITATION_DIARY_TIME_IST = '10:00';

/**
 * Module 15b: the client's reminders for a booked consultation (decided 17 Dec): 19:00 IST the
 * evening before, and 1 h before the start. The "1 h before" one is
 * not created when the start is less than 65 min away; an evening time already past is skipped.
 */
export const CONSULTATION_CLIENT_REMINDERS = {
  eveningBeforeIst: '19:00',
  hourBeforeMin: 60,
  /** Booked closer than this to the start → no "1 h before" reminder. */
  hourBeforeMinLeadMin: 65,
} as const;

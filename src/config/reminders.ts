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

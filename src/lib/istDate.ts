/** India Standard Time is UTC+05:30 all year (no daylight saving). */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Today's calendar date in India as `YYYY-MM-DD` (hearing dates are Indian court dates). */
export function todayIst(now = Date.now()): string {
  return new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** The UTC instant of `HH:MM` India time on the Indian calendar date `date` (YYYY-MM-DD). */
export function istDateTimeToUtc(date: string, hhmm: string): Date {
  return new Date(`${date}T${hhmm}:00+05:30`);
}

/** The Indian calendar date (YYYY-MM-DD) of a UTC instant. */
export function istDateOf(instant: Date): string {
  return todayIst(instant.getTime());
}

/** IST midnight at the start of `date`, as a UTC instant. */
export const istMidnight = (date: string): Date => istDateTimeToUtc(date, '00:00');

/** `date` + `days` calendar days (YYYY-MM-DD, pure calendar arithmetic). */
export function addCalendarDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

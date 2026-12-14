/**
 * Working-day helpers for a court ("is the court closed on this date?").
 *
 * Rules:
 * - Sunday: always closed.
 * - A holiday that applies to the court: closed.
 * - Saturday: High Courts / benches by their own saturday_rule; subordinate courts by the
 *   subordinate_saturday_rule of the High Court above them. A rule of `unknown` is NOT guessed.
 * - Vacation: NOT guessed either (the court may sit as a vacation bench and the registry may be
 *   open for filing). It is returned with its filingOpen flag.
 *
 * Uncertain days come back as `closed: null` with the reasons, so the caller decides.
 * TODO(Module 8, limitation): decide how s.4 (next working day) treats `closed: null` days
 * (vacation, unknown Saturday rule): probably show both dates and ask the advocate to confirm.
 */
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import * as repo from './courts.repo.js';
import type { SaturdayRule } from './courts.schemas.js';
import { courtTier } from './courts.service.js';

export type DayReason =
  | { type: 'sunday' }
  | { type: 'saturday'; rule: SaturdayRule }
  | { type: 'saturday_rule_unknown' }
  | { type: 'holiday'; name: string }
  | { type: 'vacation'; name: string; filingOpen: boolean | null };

export interface DayStatus {
  date: string;
  /** true = closed, false = open, null = not known (see reasons). */
  closed: boolean | null;
  reasons: DayReason[];
}

export interface CalendarHoliday {
  date: string;
  endDate: string | null;
  name: string;
  kind: string;
  filingOpen: boolean | null;
}

export interface CourtCalendar {
  saturdayRule: SaturdayRule;
  holidays: CalendarHoliday[];
}

const DAY_MS = 86_400_000;

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

const isHighTier = (kind: string) => kind === 'high_court' || kind === 'supreme_court';

/**
 * The Saturday rule for a court, from its chain (the court itself first, then its parents):
 * - a High Court / Supreme Court (or bench): the first known `saturday_rule` among itself and its
 *   High Court parents (a bench inherits the principal seat's own rule);
 * - any other (subordinate) court: the first known `subordinate_saturday_rule` among its High Court
 *   ancestors. The High Court's own rule is never used for courts under it.
 */
export function resolveSaturdayRule(
  chain: { kind: string; saturday_rule: string; subordinate_saturday_rule: string }[],
): SaturdayRule {
  const [self, ...ancestors] = chain;
  if (!self) return 'unknown';
  const highTier = isHighTier(self.kind);
  for (const c of highTier ? chain : ancestors) {
    if (!isHighTier(c.kind)) continue;
    const rule = highTier ? c.saturday_rule : c.subordinate_saturday_rule;
    if (rule !== 'unknown') return rule as SaturdayRule;
  }
  return 'unknown';
}

/** Pure: the status of one date given the court's calendar. */
export function dayStatus(date: string, cal: CourtCalendar): DayStatus {
  const d = new Date(`${date}T00:00:00Z`);
  const weekday = d.getUTCDay();
  const certain: DayReason[] = [];
  const uncertain: DayReason[] = [];

  if (weekday === 0) certain.push({ type: 'sunday' });
  if (weekday === 6) {
    const nth = Math.ceil(d.getUTCDate() / 7);
    switch (cal.saturdayRule) {
      case 'all_closed':
        certain.push({ type: 'saturday', rule: cal.saturdayRule });
        break;
      case 'second_fourth_closed':
        if (nth === 2 || nth === 4) certain.push({ type: 'saturday', rule: cal.saturdayRule });
        break;
      case 'first_third_closed':
        if (nth === 1 || nth === 3) certain.push({ type: 'saturday', rule: cal.saturdayRule });
        break;
      case 'unknown':
        uncertain.push({ type: 'saturday_rule_unknown' });
        break;
      case 'all_working':
        break;
    }
  }
  for (const h of cal.holidays) {
    if (date < h.date || date > (h.endDate ?? h.date)) continue;
    if (h.kind === 'vacation') {
      uncertain.push({ type: 'vacation', name: h.name, filingOpen: h.filingOpen });
    } else {
      certain.push({ type: 'holiday', name: h.name });
    }
  }

  if (certain.length > 0) return { date, closed: true, reasons: [...certain, ...uncertain] };
  if (uncertain.length > 0) return { date, closed: null, reasons: uncertain };
  return { date, closed: false, reasons: [] };
}

/**
 * Pure: the first date on or after `from` that is certainly open, plus the uncertain days passed
 * on the way (any of them might be the real answer). `date` is null if none within `maxDays`.
 */
export function nextWorkingDay(
  from: string,
  cal: CourtCalendar,
  maxDays = 400,
): { date: string | null; uncertain: DayStatus[] } {
  const uncertain: DayStatus[] = [];
  for (let i = 0; i < maxDays; i++) {
    const status = dayStatus(addDays(from, i), cal);
    if (status.closed === false) return { date: status.date, uncertain };
    if (status.closed === null) uncertain.push(status);
  }
  return { date: null, uncertain };
}

/** Loads an active court's calendar for [from, to]. Unknown or inactive court → 404. */
export async function loadCourtCalendar(
  courtId: string,
  from: string,
  to: string,
  executor: Executor = db,
): Promise<CourtCalendar> {
  const court = await repo.findActiveCourt(executor, courtId);
  if (!court) throw AppError.notFound('Court not found.');
  const [chain, rows] = await Promise.all([
    repo.findChain(executor, courtId),
    repo.listHolidays(executor, from, to, {
      court: { id: court.id, state: court.state, tier: courtTier(court.kind) },
    }),
  ]);
  return {
    saturdayRule: resolveSaturdayRule(chain),
    holidays: rows.map((r) => ({
      date: String(r.date),
      endDate: r.end_date ? String(r.end_date) : null,
      name: r.name,
      kind: r.kind,
      filingOpen: r.filing_open,
    })),
  };
}

/** Is the court closed on `date`? (true / false / null = not known). */
export async function courtDayStatus(courtId: string, date: string): Promise<DayStatus> {
  return dayStatus(date, await loadCourtCalendar(courtId, date, date));
}

/** First certainly-open day on or after `date`, with the uncertain days before it. */
export async function courtNextWorkingDay(courtId: string, date: string, maxDays = 400) {
  const cal = await loadCourtCalendar(courtId, date, addDays(date, maxDays));
  return nextWorkingDay(date, cal, maxDays);
}

/**
 * The limitation calculator (spec-v1 §8.3, plans/08-limitation.md §3). Pure: no database, no
 * clock (today is an input), so it can be tested exhaustively.
 *
 * Steps: period from the start date with s.12(1) (the start day is not counted) → s.12(2) copy
 * time (when the rule allows it) → s.4 (court closed on the last day → next working day).
 * Nothing uncertain is guessed: when an unknown day (vacation with filing status not known,
 * Saturday rule not known) affects the result, both possible dates are returned with warnings.
 */
import { dayStatus, type CourtCalendar, type DayReason } from '../courts/courts.calendar.js';

export const DISCLAIMER = 'For reference only — verify before relying on it.';
/** How far s.4 looks for a working day after the raw last date. */
export const S4_MAX_DAYS = 400;

export type Period = { days: number } | { months: number };

export interface EngineInput {
  period: Period;
  /** What the period counts from, for the texts (e.g. "Date of the decree or order"). */
  startEvent: string | null;
  copyTimeExcludable: boolean;
  orderDate: string;
  copyAppliedOn?: string | null;
  copyReceivedOn?: string | null;
  /** null = no court chosen: s.4 is not applied (warning). */
  calendar: CourtCalendar | null;
  /** Years for which holiday data exists for the court (state or court rows). */
  holidayYears?: ReadonlySet<number>;
  /** Today in India (YYYY-MM-DD). */
  today: string;
  /** A user-entered period, not an approved rule. */
  custom: boolean;
}

export interface BreakdownLine {
  step: 'start' | 'period' | 's12_1' | 's12_2' | 's4' | 'uncertain';
  text: string;
  date: string | null;
  days: number | null;
}

export interface EngineResult {
  orderDate: string;
  periodEnd: string;
  copyDaysExcluded: number;
  rawDeadline: string;
  adjustedDeadline: string;
  latestPossibleDeadline: string | null;
  certain: boolean;
  daysRemaining: number;
  breakdown: BreakdownLine[];
  assumptions: string[];
  warnings: string[];
  disclaimer: string;
}

// --- Calendar arithmetic (UTC dates as plain calendar days) ------------------------------------

const DAY_MS = 86_400_000;
const parse = (d: string) => Date.parse(`${d}T00:00:00Z`);
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const addDays = (date: string, days: number) => fmt(parse(date) + days * DAY_MS);
export const daysBetween = (from: string, to: string) =>
  Math.round((parse(to) - parse(from)) / DAY_MS);

/**
 * `date` + `months` calendar months: the same day of the month; if the target month is shorter,
 * its last day (31 Jan + 1 month = 28 Feb, or 29 Feb in a leap year).
 */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const ty = Math.floor(total / 12);
  const tm = total % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return fmt(Date.UTC(ty, tm, Math.min(d, last)));
}

/** "dd Mon yyyy" for texts. */
export function human(date: string): string {
  const d = new Date(parse(date));
  const mon = d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()}`;
}

export function describePeriod(p: Period): string {
  if ('days' in p) return `${p.days} day${p.days === 1 ? '' : 's'}`;
  if (p.months % 12 === 0) {
    const y = p.months / 12;
    return `${y} year${y === 1 ? '' : 's'}`;
  }
  return `${p.months} month${p.months === 1 ? '' : 's'}`;
}

// --- Texts ------------------------------------------------------------------------------------

export const S12_2_METHOD =
  's.12(2) copy time: the days after the day you applied for the certified copy, up to and ' +
  'including the day you received it, are excluded (received date − applied date, in days). The ' +
  'day you applied is not excluded.';

const S12_1 =
  's.12(1): the day the period starts from is not counted; counting starts the next day.';
const MONTHS_RULE =
  'Months and years end on the same date of the later month; if that month is shorter, on its ' +
  'last day (e.g. 31 Jan + 1 month = 28 Feb, or 29 Feb in a leap year).';
const S4_RULE =
  's.4: if the last date falls on a day the court is closed, the next day it is open is used.';
const NOT_APPLIED =
  'Other exclusions (ss.13–15, 17) and condonation of delay (s.5) are not applied.';

// --- s.4 ----------------------------------------------------------------------------------------

type DayKind = 'open' | 'closed' | 'uncertain';

interface Classified {
  date: string;
  kind: DayKind;
  reasons: DayReason[];
  /** Vacation days where filing is open (counted as open). */
  filingOpenVacations: string[];
}

/** dayStatus + the filing flag of vacations: open = working day for filing. */
function classify(date: string, cal: CourtCalendar): Classified {
  const status = dayStatus(date, cal);
  let closed = false;
  let uncertain = false;
  const filingOpenVacations: string[] = [];
  for (const r of status.reasons) {
    if (r.type === 'sunday' || r.type === 'saturday' || r.type === 'holiday') closed = true;
    else if (r.type === 'saturday_rule_unknown') uncertain = true;
    else if (r.type === 'vacation') {
      if (r.filingOpen === false) closed = true;
      else if (r.filingOpen === null) uncertain = true;
      else filingOpenVacations.push(r.name);
    }
  }
  return {
    date,
    kind: closed ? 'closed' : uncertain ? 'uncertain' : 'open',
    reasons: status.reasons,
    filingOpenVacations,
  };
}

function reasonText(r: DayReason): string {
  switch (r.type) {
    case 'sunday':
      return 'Sunday';
    case 'saturday':
      return 'Saturday (court closed)';
    case 'saturday_rule_unknown':
      return 'Saturday (rule not known)';
    case 'holiday':
      return r.name;
    case 'vacation':
      return r.name;
  }
}

/** Groups consecutive uncertain days by what makes them uncertain, for one warning each. */
function uncertainWarnings(days: Classified[]): string[] {
  const out: string[] = [];
  const vacations = new Map<string, string[]>();
  const saturdays: string[] = [];
  for (const d of days) {
    for (const r of d.reasons) {
      if (r.type === 'vacation' && r.filingOpen === null) {
        vacations.set(r.name, [...(vacations.get(r.name) ?? []), d.date]);
      } else if (r.type === 'saturday_rule_unknown') {
        saturdays.push(d.date);
      }
    }
  }
  for (const [name, dates] of vacations) {
    const first = dates[0]!;
    const last = dates[dates.length - 1]!;
    const span = first === last ? human(first) : `${human(first)} – ${human(last)}`;
    out.push(
      `${name} (${span}): it is not known whether filing is open, so these days may count — check with the registry.`,
    );
  }
  if (saturdays.length > 0) {
    out.push(
      `The Saturday rule is not known for this court: ${saturdays.map(human).join(', ')} may be a working day.`,
    );
  }
  return out;
}

// --- Calculate ----------------------------------------------------------------------------------

export function calculate(input: EngineInput): EngineResult {
  const breakdown: BreakdownLine[] = [];
  const assumptions: string[] = [S12_1];
  const warnings: string[] = [];
  const line = (
    step: BreakdownLine['step'],
    text: string,
    date: string | null = null,
    days: number | null = null,
  ) => breakdown.push({ step, text, date, days });

  // 1. Period end (s.12(1): the start day is excluded, so + N days / months from it).
  const start = input.orderDate;
  line('start', `Start: ${input.startEvent ?? 'start date'} — ${human(start)}`, start);
  line('s12_1', 'Day of the start date not counted (s.12(1)).', null, null);
  const periodEnd =
    'days' in input.period
      ? addDays(start, input.period.days)
      : addMonths(start, input.period.months);
  line('period', `Period: ${describePeriod(input.period)} → ${human(periodEnd)}`, periodEnd);
  if ('months' in input.period) assumptions.push(MONTHS_RULE);

  // 2. s.12(2) copy time. The counting method is always listed (decided 15 Dec).
  assumptions.push(S12_2_METHOD);
  let copyDays = 0;
  const applied = input.copyAppliedOn ?? null;
  const received = input.copyReceivedOn ?? null;
  if (applied) {
    if (!input.copyTimeExcludable) {
      warnings.push(
        'This rule does not allow excluding the time taken to get a copy (s.12(2)); the copy dates were not used.',
      );
    } else if (!received) {
      warnings.push(
        'Copy not received yet: its time is not excluded. Enter the date you receive it; the last date will move.',
      );
    } else if (applied > periodEnd) {
      warnings.push(
        'The copy was applied for after the period had ended, so its time is not excluded (s.12(2)).',
      );
    } else {
      copyDays = daysBetween(applied, received);
      line(
        's12_2',
        `Copy time excluded (s.12(2)): applied ${human(applied)}, received ${human(received)} → ${copyDays} day${copyDays === 1 ? '' : 's'}`,
        null,
        copyDays,
      );
    }
  }
  const raw = addDays(periodEnd, copyDays);
  if (copyDays > 0) line('s12_2', `Last date before checking court holidays: ${human(raw)}`, raw);

  // 3. s.4 next working day.
  let adjusted = raw;
  let latest: string | null = null;
  let certain = false;
  if (!input.calendar) {
    warnings.push(
      'No court chosen: court holidays and weekends were not checked (s.4). Choose the court to check them.',
    );
  } else {
    assumptions.push(S4_RULE);
    const cal = input.calendar;
    const uncertainDays: Classified[] = [];
    const closedDays: Classified[] = [];
    const vacationOpen = new Set<string>();
    let open: string | null = null;
    let lastScanned = raw;
    for (let i = 0; i < S4_MAX_DAYS; i++) {
      const date = addDays(raw, i);
      lastScanned = date;
      const c = classify(date, cal);
      c.filingOpenVacations.forEach((v) => vacationOpen.add(v));
      if (c.kind === 'open') {
        open = date;
        break;
      }
      if (c.kind === 'closed') closedDays.push(c);
      else uncertainDays.push(c);
    }
    for (const name of vacationOpen) {
      assumptions.push(
        `${name}: filing is open during the vacation, so those days count as working days.`,
      );
    }
    if (closedDays.length > 0) {
      const shown = closedDays.slice(0, 10);
      const list = shown.map((d) => `${human(d.date)} (${d.reasons.map(reasonText).join(', ')})`);
      line(
        's4',
        `Court closed: ${list.join('; ')}${closedDays.length > shown.length ? '; …' : ''}`,
        null,
        closedDays.length,
      );
    }
    if (uncertainDays.length === 0 && open) {
      adjusted = open;
      certain = true;
    } else if (open) {
      adjusted = uncertainDays[0]!.date;
      latest = open;
      warnings.push(...uncertainWarnings(uncertainDays));
      warnings.push(
        `The last date is ${human(adjusted)} if the court is open on those days, or ${human(latest)} if it is closed. Rely on the earlier date.`,
      );
      line(
        'uncertain',
        `Not certain: earliest ${human(adjusted)}, latest ${human(latest)}`,
        adjusted,
      );
    } else {
      adjusted = uncertainDays[0]?.date ?? raw;
      warnings.push(...uncertainWarnings(uncertainDays));
      warnings.push(
        `No day the court is certainly open was found within ${S4_MAX_DAYS} days; check the court calendar.`,
      );
    }
    if (adjusted !== raw) {
      line('s4', `Next working day (s.4): ${human(adjusted)}`, adjusted);
    }

    // Holiday data coverage for the years looked at.
    if (input.holidayYears) {
      const end = latest ?? (open ? open : lastScanned);
      const y0 = Number(raw.slice(0, 4));
      const y1 = Number(end.slice(0, 4));
      for (let y = y0; y <= y1; y++) {
        if (!input.holidayYears.has(y)) {
          warnings.push(
            `Court holidays for ${y} are not loaded for this court; only Sundays and Saturdays were checked.`,
          );
        }
      }
    }
  }
  assumptions.push(NOT_APPLIED);

  if (input.custom) {
    warnings.push('Custom period: not from an approved rule — check the period yourself.');
  }
  const daysRemaining = daysBetween(input.today, adjusted);
  if (daysRemaining < 0) {
    warnings.push('The last date has passed. Condonation of delay (s.5) is not calculated.');
  }

  return {
    orderDate: start,
    periodEnd,
    copyDaysExcluded: copyDays,
    rawDeadline: raw,
    adjustedDeadline: adjusted,
    latestPossibleDeadline: latest,
    certain,
    daysRemaining,
    breakdown,
    assumptions,
    warnings,
    disclaimer: DISCLAIMER,
  };
}

import { describe, expect, it } from 'vitest';
import type { CalendarHoliday, CourtCalendar } from '../courts/courts.calendar.js';
import type { SaturdayRule } from '../courts/courts.schemas.js';
import {
  addMonths,
  calculate,
  DISCLAIMER,
  S12_2_METHOD,
  type EngineInput,
} from './limitation.engine.js';

const cal = (
  saturdayRule: SaturdayRule = 'all_working',
  holidays: Partial<CalendarHoliday>[] = [],
): CourtCalendar => ({
  saturdayRule,
  holidays: holidays.map((h) => ({
    date: h.date!,
    endDate: h.endDate ?? null,
    name: h.name ?? 'Holiday',
    kind: h.kind ?? 'holiday',
    filingOpen: h.filingOpen ?? null,
  })),
});

const run = (over: Partial<EngineInput>) =>
  calculate({
    period: { days: 30 },
    startEvent: 'Date of the order',
    copyTimeExcludable: true,
    orderDate: '2027-01-15',
    calendar: null,
    today: '2027-01-01',
    custom: false,
    ...over,
  });

describe('period arithmetic', () => {
  it('days: s.12(1) start day not counted (90 days from 1 Jan → 1 Apr)', () => {
    const r = run({ period: { days: 90 }, orderDate: '2027-01-01' });
    expect(r.periodEnd).toBe('2027-04-01');
    expect(r.rawDeadline).toBe('2027-04-01');
    expect(r.assumptions[0]).toMatch(/s\.12\(1\)/);
  });

  it.each([
    ['2027-01-31', 1, '2027-02-28'],
    ['2028-01-31', 1, '2028-02-29'],
    ['2028-02-29', 12, '2029-02-28'],
    ['2027-04-30', 1, '2027-05-30'],
    ['2027-08-31', 6, '2028-02-29'],
    ['2028-02-29', 36, '2031-02-28'],
    ['2027-12-15', 3, '2028-03-15'],
    ['2027-03-31', -1, '2027-02-28'],
  ])('addMonths(%s, %i) = %s', (date, months, expected) => {
    expect(addMonths(date, months)).toBe(expected);
  });

  it('months: the month-end rule is listed as an assumption', () => {
    const r = run({ period: { months: 1 }, orderDate: '2027-01-31' });
    expect(r.rawDeadline).toBe('2027-02-28');
    expect(r.assumptions.some((a) => a.includes('31 Jan + 1 month'))).toBe(true);
    expect(r.breakdown.find((b) => b.step === 'period')?.text).toContain('1 month');
  });
});

describe('s.12(2) copy time', () => {
  it('excludes received − applied days and always lists the method', () => {
    const r = run({ copyAppliedOn: '2027-01-18', copyReceivedOn: '2027-02-05' });
    expect(r.periodEnd).toBe('2027-02-14');
    expect(r.copyDaysExcluded).toBe(18);
    expect(r.rawDeadline).toBe('2027-03-04');
    expect(r.assumptions).toContain(S12_2_METHOD);
    expect(r.breakdown.find((b) => b.step === 's12_2')?.days).toBe(18);
  });

  it('the method is listed even when no copy dates are given', () => {
    expect(run({}).assumptions).toContain(S12_2_METHOD);
  });

  it('only the applied date → not applied, with a warning', () => {
    const r = run({ copyAppliedOn: '2027-01-18' });
    expect(r.copyDaysExcluded).toBe(0);
    expect(r.rawDeadline).toBe('2027-02-14');
    expect(r.warnings.join(' ')).toMatch(/Copy not received yet/);
  });

  it('applied after the period ended → not applied, with a warning', () => {
    const r = run({ copyAppliedOn: '2027-02-20', copyReceivedOn: '2027-02-25' });
    expect(r.copyDaysExcluded).toBe(0);
    expect(r.warnings.join(' ')).toMatch(/after the period had ended/);
  });

  it('a rule that does not allow it ignores the dates, with a warning', () => {
    const r = run({
      copyTimeExcludable: false,
      copyAppliedOn: '2027-01-18',
      copyReceivedOn: '2027-02-05',
    });
    expect(r.copyDaysExcluded).toBe(0);
    expect(r.rawDeadline).toBe('2027-02-14');
    expect(r.warnings.join(' ')).toMatch(/does not allow/);
  });

  it('copy days are added before s.4', () => {
    // 14 Feb + 18 = 4 Mar (Thu); a holiday on 4 Mar moves it to 5 Mar.
    const r = run({
      copyAppliedOn: '2027-01-18',
      copyReceivedOn: '2027-02-05',
      calendar: cal('all_working', [{ date: '2027-03-04', name: 'Local holiday' }]),
    });
    expect(r.rawDeadline).toBe('2027-03-04');
    expect(r.adjustedDeadline).toBe('2027-03-05');
    expect(r.certain).toBe(true);
  });
});

describe('s.4 next working day', () => {
  it('an open raw date is unchanged and certain', () => {
    const r = run({ calendar: cal() }); // 14 Feb 2027 is a Sunday → use 13 days instead
    const open = run({ period: { days: 14 }, calendar: cal() }); // 29 Jan (Fri)
    expect(open.adjustedDeadline).toBe('2027-01-29');
    expect(open.certain).toBe(true);
    expect(open.latestPossibleDeadline).toBeNull();
    expect(r.adjustedDeadline).toBe('2027-02-15'); // Sunday → Monday
  });

  it('several closed days in a row: Sunday + two holidays → Wednesday', () => {
    const r = run({
      orderDate: '2027-03-01',
      period: { days: 6 }, // Sun 7 Mar
      calendar: cal('all_working', [
        { date: '2027-03-08', name: 'Holiday A' },
        { date: '2027-03-09', name: 'Holiday B' },
      ]),
    });
    expect(r.rawDeadline).toBe('2027-03-07');
    expect(r.adjustedDeadline).toBe('2027-03-10');
    expect(r.certain).toBe(true);
    const s4 = r.breakdown.find((b) => b.step === 's4' && b.days !== null);
    expect(s4?.days).toBe(3);
    expect(s4?.text).toContain('Sunday');
    expect(s4?.text).toContain('Holiday A');
  });

  it('second Saturday closed (second_fourth_closed) → Monday', () => {
    const r = run({
      orderDate: '2027-03-01',
      period: { days: 12 },
      calendar: cal('second_fourth_closed'),
    });
    expect(r.rawDeadline).toBe('2027-03-13');
    expect(r.adjustedDeadline).toBe('2027-03-15');
    expect(r.certain).toBe(true);
  });

  it('a holiday range (end date) is skipped as a whole', () => {
    const r = run({
      orderDate: '2027-03-01',
      period: { days: 7 }, // Mon 8 Mar
      calendar: cal('all_working', [
        { date: '2027-03-08', endDate: '2027-03-10', name: 'Festival' },
      ]),
    });
    expect(r.adjustedDeadline).toBe('2027-03-11');
  });

  it('no court → no s.4, not certain, warning', () => {
    const r = run({ period: { days: 30 } });
    expect(r.adjustedDeadline).toBe(r.rawDeadline);
    expect(r.certain).toBe(false);
    expect(r.warnings.join(' ')).toMatch(/No court chosen/);
  });
});

describe('uncertain days are never guessed', () => {
  const vacation = (filingOpen: boolean | null) =>
    cal('all_working', [
      {
        date: '2027-05-10',
        endDate: '2027-06-06',
        name: 'Summer vacation',
        kind: 'vacation',
        filingOpen,
      },
    ]);

  it('vacation with filing not known → earliest + latest, warnings, certain false', () => {
    const r = run({ orderDate: '2027-05-01', period: { days: 9 }, calendar: vacation(null) });
    expect(r.rawDeadline).toBe('2027-05-10');
    expect(r.adjustedDeadline).toBe('2027-05-10');
    expect(r.latestPossibleDeadline).toBe('2027-06-07');
    expect(r.certain).toBe(false);
    const w = r.warnings.join(' ');
    expect(w).toMatch(/Summer vacation .* not known whether filing is open/);
    expect(w).toMatch(/Rely on the earlier date/);
    expect(r.breakdown.some((b) => b.step === 'uncertain')).toBe(true);
  });

  it('vacation with filing open → open, with an assumption', () => {
    const r = run({ orderDate: '2027-05-01', period: { days: 9 }, calendar: vacation(true) });
    expect(r.adjustedDeadline).toBe('2027-05-10');
    expect(r.certain).toBe(true);
    expect(r.assumptions.join(' ')).toMatch(/Summer vacation: filing is open/);
  });

  it('vacation with filing closed → after the vacation', () => {
    const r = run({ orderDate: '2027-05-01', period: { days: 9 }, calendar: vacation(false) });
    expect(r.adjustedDeadline).toBe('2027-06-07');
    expect(r.certain).toBe(true);
  });

  it('Saturday rule unknown → Saturday or Monday (the Sunday in between is closed)', () => {
    const r = run({ orderDate: '2027-03-01', period: { days: 5 }, calendar: cal('unknown') });
    expect(r.rawDeadline).toBe('2027-03-06');
    expect(r.adjustedDeadline).toBe('2027-03-06');
    expect(r.latestPossibleDeadline).toBe('2027-03-08');
    expect(r.warnings.join(' ')).toMatch(/Saturday rule is not known/);
  });

  it('nothing certainly open within 400 days → a warning, no guess', () => {
    const r = run({
      orderDate: '2027-03-01',
      period: { days: 7 },
      calendar: cal('all_working', [{ date: '2027-03-01', endDate: '2029-12-31', name: 'Closed' }]),
    });
    expect(r.warnings.join(' ')).toMatch(/No day the court is certainly open/);
  });
});

describe('coverage, today, custom, disclaimer', () => {
  it('warns about years without holiday data', () => {
    const missing = run({ calendar: cal(), holidayYears: new Set([2026]) });
    expect(missing.warnings.join(' ')).toMatch(/Court holidays for 2027 are not loaded/);
    const loaded = run({ calendar: cal(), holidayYears: new Set([2027]) });
    expect(loaded.warnings.join(' ')).not.toMatch(/not loaded/);
  });

  it('daysRemaining from today (IST), negative with a warning', () => {
    expect(run({ period: { days: 14 }, today: '2027-01-19' }).daysRemaining).toBe(10);
    const late = run({ period: { days: 14 }, today: '2027-02-01' });
    expect(late.daysRemaining).toBe(-3);
    expect(late.warnings.join(' ')).toMatch(/last date has passed/);
  });

  it('custom period is marked; the disclaimer is always there', () => {
    const r = run({ custom: true });
    expect(r.warnings.join(' ')).toMatch(/Custom period/);
    expect(r.disclaimer).toBe(DISCLAIMER);
    expect(run({}).disclaimer).toBe('For reference only — verify before relying on it.');
    expect(run({}).assumptions.join(' ')).toMatch(/ss\.13–15, 17/);
  });
});

import { describe, expect, it } from 'vitest';
import {
  addDays,
  dayStatus,
  nextWorkingDay,
  resolveSaturdayRule,
  type CourtCalendar,
} from './courts.calendar.js';

const cal = (over: Partial<CourtCalendar> = {}): CourtCalendar => ({
  saturdayRule: 'second_fourth_closed',
  holidays: [],
  ...over,
});

// May 2027: Sat 1, 8, 15, 22, 29; Sun 2, 9, 16, 23, 30.
describe('dayStatus', () => {
  it('Sunday is always closed', () => {
    expect(dayStatus('2027-05-02', cal({ saturdayRule: 'all_working' }))).toEqual({
      date: '2027-05-02',
      closed: true,
      reasons: [{ type: 'sunday' }],
    });
  });

  it('a weekday without holidays is open', () => {
    expect(dayStatus('2027-05-04', cal())).toEqual({
      date: '2027-05-04',
      closed: false,
      reasons: [],
    });
  });

  it('Saturday rules: 2nd/4th, 1st/3rd, all closed, all working', () => {
    const second = cal({ saturdayRule: 'second_fourth_closed' });
    expect(dayStatus('2027-05-01', second).closed).toBe(false); // 1st
    expect(dayStatus('2027-05-08', second).closed).toBe(true); // 2nd
    expect(dayStatus('2027-05-15', second).closed).toBe(false); // 3rd
    expect(dayStatus('2027-05-22', second).closed).toBe(true); // 4th
    expect(dayStatus('2027-05-29', second).closed).toBe(false); // 5th

    const first = cal({ saturdayRule: 'first_third_closed' });
    expect(dayStatus('2027-05-01', first).closed).toBe(true);
    expect(dayStatus('2027-05-08', first).closed).toBe(false);
    expect(dayStatus('2027-05-15', first).closed).toBe(true);

    expect(dayStatus('2027-05-08', cal({ saturdayRule: 'all_closed' })).closed).toBe(true);
    expect(dayStatus('2027-05-08', cal({ saturdayRule: 'all_working' })).closed).toBe(false);
  });

  it('unknown Saturday rule → closed null, not guessed', () => {
    expect(dayStatus('2027-05-08', cal({ saturdayRule: 'unknown' }))).toEqual({
      date: '2027-05-08',
      closed: null,
      reasons: [{ type: 'saturday_rule_unknown' }],
    });
    // A weekday is unaffected by the unknown rule.
    expect(dayStatus('2027-05-04', cal({ saturdayRule: 'unknown' })).closed).toBe(false);
  });

  it('a holiday (single day or range) closes the court', () => {
    const c = cal({
      holidays: [
        { date: '2027-05-04', endDate: null, name: 'One day', kind: 'holiday', filingOpen: null },
        {
          date: '2027-05-10',
          endDate: '2027-05-12',
          name: 'Range',
          kind: 'holiday',
          filingOpen: null,
        },
      ],
    });
    expect(dayStatus('2027-05-04', c)).toMatchObject({
      closed: true,
      reasons: [{ type: 'holiday', name: 'One day' }],
    });
    expect(dayStatus('2027-05-11', c).closed).toBe(true);
    expect(dayStatus('2027-05-13', c).closed).toBe(false);
  });

  it('vacation → closed null with filingOpen (true / false / unknown)', () => {
    for (const filingOpen of [true, false, null]) {
      const c = cal({
        holidays: [
          {
            date: '2027-05-10',
            endDate: '2027-06-06',
            name: 'Summer',
            kind: 'vacation',
            filingOpen,
          },
        ],
      });
      expect(dayStatus('2027-05-12', c)).toEqual({
        date: '2027-05-12',
        closed: null,
        reasons: [{ type: 'vacation', name: 'Summer', filingOpen }],
      });
    }
  });

  it('a certain closure wins over an uncertain one, and both reasons are kept', () => {
    const c = cal({
      holidays: [
        {
          date: '2027-05-10',
          endDate: '2027-06-06',
          name: 'Summer',
          kind: 'vacation',
          filingOpen: null,
        },
      ],
    });
    // Sunday inside the vacation.
    expect(dayStatus('2027-05-16', c)).toEqual({
      date: '2027-05-16',
      closed: true,
      reasons: [{ type: 'sunday' }, { type: 'vacation', name: 'Summer', filingOpen: null }],
    });
  });
});

describe('nextWorkingDay', () => {
  it('returns the date itself when open', () => {
    expect(nextWorkingDay('2027-05-04', cal())).toEqual({ date: '2027-05-04', uncertain: [] });
  });

  it('skips a chain of closed days (holiday + 2nd Saturday + Sunday)', () => {
    const c = cal({
      holidays: [
        { date: '2027-05-07', endDate: null, name: 'Fri', kind: 'holiday', filingOpen: null },
      ],
    });
    expect(nextWorkingDay('2027-05-07', c).date).toBe('2027-05-10');
  });

  it('reports uncertain days passed on the way (vacation)', () => {
    const c = cal({
      holidays: [
        {
          date: '2027-05-10',
          endDate: '2027-05-12',
          name: 'Vac',
          kind: 'vacation',
          filingOpen: null,
        },
      ],
    });
    const r = nextWorkingDay('2027-05-10', c);
    expect(r.date).toBe('2027-05-13');
    expect(r.uncertain.map((d) => d.date)).toEqual(['2027-05-10', '2027-05-11', '2027-05-12']);
  });

  it('crosses the year boundary', () => {
    const c = cal({
      holidays: [
        {
          date: '2027-12-31',
          endDate: '2028-01-01',
          name: 'NY',
          kind: 'holiday',
          filingOpen: null,
        },
      ],
    });
    // Fri 31 Dec holiday, Sat 1 Jan holiday, Sun 2 Jan → Mon 3 Jan.
    expect(nextWorkingDay('2027-12-31', c).date).toBe('2028-01-03');
  });

  it('null when nothing is certainly open within maxDays', () => {
    expect(
      nextWorkingDay(
        '2027-05-01',
        cal({
          saturdayRule: 'all_closed',
          holidays: [
            {
              date: '2027-05-01',
              endDate: '2027-12-31',
              name: 'Long',
              kind: 'holiday',
              filingOpen: null,
            },
          ],
        }),
        30,
      ),
    ).toEqual({ date: null, uncertain: [] });
  });
});

describe('helpers', () => {
  it('addDays', () => {
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });

  it('resolveSaturdayRule: a High Court bench inherits the principal seat own rule', () => {
    expect(resolveSaturdayRule([])).toBe('unknown');
    expect(
      resolveSaturdayRule([
        { kind: 'high_court', saturday_rule: 'unknown', subordinate_saturday_rule: 'all_working' }, // bench
        {
          kind: 'high_court',
          saturday_rule: 'second_fourth_closed',
          subordinate_saturday_rule: 'all_working',
        }, // principal seat
      ]),
    ).toBe('second_fourth_closed');
    expect(
      resolveSaturdayRule([
        { kind: 'high_court', saturday_rule: 'unknown', subordinate_saturday_rule: 'all_closed' },
      ]),
    ).toBe('unknown');
  });

  it('resolveSaturdayRule: a subordinate court uses the HC subordinate rule, never the HC own rule', () => {
    const hc = (own: string, sub: string) => ({
      kind: 'high_court',
      saturday_rule: own,
      subordinate_saturday_rule: sub,
    });
    const district = {
      kind: 'district_court',
      saturday_rule: 'all_closed', // ignored: a subordinate court's own column is not used
      subordinate_saturday_rule: 'unknown',
    };
    // HC's own rule known, subordinate rule unknown → unknown (not inherited).
    expect(resolveSaturdayRule([district, hc('second_fourth_closed', 'unknown')])).toBe('unknown');
    // HC subordinate rule known → used.
    expect(resolveSaturdayRule([district, hc('second_fourth_closed', 'all_working')])).toBe(
      'all_working',
    );
    // Bench without a subordinate rule → principal seat's subordinate rule.
    expect(
      resolveSaturdayRule([
        district,
        hc('unknown', 'unknown'),
        hc('all_closed', 'first_third_closed'),
      ]),
    ).toBe('first_third_closed');
    // No HC above → unknown.
    expect(resolveSaturdayRule([district])).toBe('unknown');
  });
});

import { describe, expect, it } from 'vitest';
import {
  advocateLabel,
  allowedFrom,
  canMove,
  istWhen,
  LEAD_STAGES,
  nextStep,
  type LeadStage,
} from './lead-stage.js';

/** The full transition table from plans/12-leads.md: [from, to] pairs that are allowed. */
const ALLOWED: Array<[LeadStage, LeadStage]> = [
  ['new', 'contacted'],
  ['new', 'consultation'],
  ['new', 'quoted'],
  ['new', 'retained'],
  ['new', 'closed'],
  ['contacted', 'consultation'],
  ['contacted', 'quoted'],
  ['contacted', 'retained'],
  ['contacted', 'closed'],
  ['consultation', 'quoted'],
  ['consultation', 'retained'],
  ['consultation', 'closed'],
  ['quoted', 'retained'],
  ['quoted', 'closed'],
  ['closed', 'contacted'],
];
const isAllowed = (from: LeadStage, to: LeadStage) =>
  ALLOWED.some(([f, t]) => f === from && t === to);

describe('canMove: every pair of stages', () => {
  for (const from of LEAD_STAGES) {
    for (const to of LEAD_STAGES) {
      const expected = isAllowed(from, to);
      it(`${from} → ${to} is ${expected ? 'allowed' : 'blocked'}`, () => {
        expect(canMove(from, to)).toBe(expected);
      });
    }
  }

  it('retained is final', () => {
    expect(allowedFrom('retained')).toEqual([]);
  });

  it('closed can only reopen to contacted', () => {
    expect(allowedFrom('closed')).toEqual(['contacted']);
  });

  it('no stage can move back to new', () => {
    for (const from of LEAD_STAGES) expect(canMove(from, 'new')).toBe(false);
  });
});

describe('nextStep', () => {
  const at = new Date('2026-12-18T11:30:00Z'); // Fri 18 Dec, 5:00 PM IST

  it('formats IST times', () => {
    expect(istWhen(at)).toBe('Fri 18 Dec, 5:00 PM');
  });

  it('follow-up wins over the stage default', () => {
    const s = nextStep({
      stage: 'contacted',
      followUpAt: at,
      consultationAt: null,
      closedReason: null,
    });
    expect(s).toContain('Fri 18 Dec, 5:00 PM');
  });

  it('every stage has a line', () => {
    for (const stage of LEAD_STAGES) {
      const s = nextStep({
        stage,
        followUpAt: null,
        consultationAt: stage === 'consultation' ? at : null,
        closedReason: stage === 'closed' ? 'lost' : null,
      });
      expect(s.length).toBeGreaterThan(0);
    }
  });
});

describe('advocateLabel (referral sourceDetail)', () => {
  it('adds exactly one "Adv." prefix, whatever the stored name starts with', () => {
    expect(advocateLabel('Rohit Gokhale')).toBe('Adv. Rohit Gokhale');
    expect(advocateLabel('Adv. Rohit Gokhale')).toBe('Adv. Rohit Gokhale');
    expect(advocateLabel('adv Rohit Gokhale')).toBe('Adv. Rohit Gokhale');
    expect(advocateLabel('Adv.Rohit Gokhale')).toBe('Adv. Rohit Gokhale');
    expect(advocateLabel('Advocate Rohit Gokhale')).toBe('Adv. Rohit Gokhale');
    expect(advocateLabel('Adv. Adv. Rohit Gokhale')).toBe('Adv. Rohit Gokhale');
    expect(advocateLabel('  Adv.  Rohit Gokhale ')).toBe('Adv. Rohit Gokhale');
  });

  it('keeps names that only start with the letters "Adv"', () => {
    expect(advocateLabel('Advait Kulkarni')).toBe('Adv. Advait Kulkarni');
    expect(advocateLabel('Advika Rao')).toBe('Adv. Advika Rao');
  });

  it('a name that is only the title keeps it', () => {
    expect(advocateLabel('Adv.')).toBe('Adv. Adv.');
  });
});

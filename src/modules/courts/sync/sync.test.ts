import { beforeEach, describe, expect, it } from 'vitest';
import { resetState } from '../../../../tests/helpers/db.js';
import { db } from '../../../db/kysely.js';
import { isDue, latestSlot, PERIODIC_JOBS } from '../../../jobs/jobs.js';
import type { CourtStructureProvider, SourceComplex } from './provider.js';
import { runCourtSync } from './sync.js';

const complex = (
  stateCode: string,
  districtCode: string,
  districtName: string,
  complexCode: string,
  complexName: string,
): SourceComplex => ({ stateCode, districtCode, districtName, complexCode, complexName });

describe('runCourtSync', () => {
  const GOA_HC = 'High Court of Bombay at Goa';
  const PUNE = 'District and Sessions Court, Pune';
  let complexes: SourceComplex[];
  let puneId: string;
  const source = (): CourtStructureProvider => ({
    name: 'ecourtsindia',
    states: async () => [
      { code: 'GA', name: 'Goa' },
      { code: 'MH', name: 'Maharashtra' },
      { code: 'SC', name: 'India' },
    ],
    complexes: async (s) => complexes.filter((c) => c.stateCode === s),
  });
  const sync = (apply = true, extra = {}) => runCourtSync({ provider: source(), apply, ...extra });
  const court = (name: string) =>
    db.selectFrom('courts').selectAll().where('name', '=', name).executeTakeFirst();
  const all = () => db.selectFrom('courts').selectAll().orderBy('id').execute();

  beforeEach(async () => {
    await resetState();
    complexes = [
      complex('SC', '0', 'Supreme Court Of India', '0', 'Supreme Court of India'),
      complex('MH', 'HC', 'Bombay High Court', '1', 'Principal Bench,Appellate Side'),
      complex('MH', 'HC', 'Bombay High Court', '4', 'Bench at Nagpur'),
      complex('MH', 'HC', 'Bombay High Court', '5', GOA_HC),
      complex('MH', '25', 'Pune', '1010001', 'Pune, District and Sessions Court'),
      complex('MH', '25', 'Pune', '1010002', 'Bhor, Civil Court'),
      complex('GA', '1', 'North Goa', '1300011', 'Bicholim, Civil and Criminal Court'),
    ];
    const mh = 'Maharashtra';
    const rows = await db
      .insertInto('courts')
      .values([
        { name: PUNE, kind: 'district_court', state: mh, district: 'Pune District' },
        { name: 'Supreme Court of India', kind: 'supreme_court', state: 'Delhi' },
        { name: 'Bombay High Court', kind: 'high_court', state: mh },
        { name: GOA_HC, kind: 'high_court', state: 'Goa' },
        { name: 'Pune District Consumer Commission', kind: 'consumer_commission', state: mh },
      ])
      .returning(['id', 'name'])
      .execute();
    puneId = rows.find((r) => r.name === PUNE)!.id;
  });

  it('dry run writes nothing and reports the same numbers as the apply', async () => {
    const before = await all();
    const dry = await sync(false);
    expect(await all()).toEqual(before);
    expect(await db.selectFrom('audit_logs').selectAll().execute()).toHaveLength(0);
    const real = await sync();
    expect(dry.totals).toEqual(real.totals);
    expect(real.totals).toMatchObject({ new: 3, matched: 4, failedStates: 0 });
    expect(real.matching.unmatched.map((u) => u.name)).toEqual([
      'Pune District Consumer Commission',
    ]);
    const audit = await db.selectFrom('audit_logs').select('action').execute();
    expect(audit.map((a) => a.action)).toEqual(['courts.sync']);
  });

  it('matches our courts without changing them, links parents; a second run changes nothing', async () => {
    await sync();
    const pune = await court(PUNE);
    const bombay = await court('Bombay High Court');
    expect(pune).toMatchObject({
      id: puneId,
      source: 'manual',
      district: 'Pune District', // ours, kept
      city: 'Pune', // was blank, filled
      external_complex_code: '1010001',
      parent_court_id: bombay!.id,
    });
    expect((await court('Bombay High Court, Nagpur Bench'))?.parent_court_id).toBe(bombay!.id);
    expect((await court('Civil and Criminal Court, Bicholim'))?.parent_court_id).toBe(
      (await court(GOA_HC))!.id,
    );
    const data = async () =>
      (await all()).map((c) => ({ ...c, updated_at: null, last_synced_at: null }));
    const before = await data();
    const again = await sync();
    expect(again.totals).toMatchObject({ new: 0, updated: 0, matched: 0, unchanged: 7 });
    expect(await data()).toEqual(before);
  });

  it('updates its own courts, never a locked field; a moved complex keeps its row', async () => {
    await sync();
    const bhor = (await court('Civil Court, Bhor'))!;
    await db
      .updateTable('courts')
      .set({ name: 'Bhor Civil Court (checked)', admin_locked_fields: ['name'] })
      .where('id', '=', bhor.id)
      .execute();
    complexes = complexes.map((c) =>
      c.complexCode === '1010002'
        ? complex('MH', '77', 'Bhor New', '1010002', 'Bhor, Civil Judge Senior Division')
        : c,
    );
    expect((await sync()).totals).toMatchObject({ new: 0, updated: 1 });
    expect(await court('Bhor Civil Court (checked)')).toMatchObject({
      id: bhor.id,
      kind: 'civil_judge_senior',
      district: 'Bhor New',
      external_district_code: '77',
    });
  });

  it('switches a court off after 2 misses, never deletes, switches it on again', async () => {
    await sync();
    const full = complexes;
    complexes = full.filter((c) => !['1010001', '1010002'].includes(c.complexCode));
    expect((await sync()).totals).toMatchObject({ deactivationCandidates: 1, deactivated: 0 });
    await sync(true, { countMisses: false }); // the same cached answer is not a second miss
    expect((await court('Civil Court, Bhor'))?.is_active).toBe(true);
    expect((await sync()).totals.deactivated).toBe(1);
    expect(await court('Civil Court, Bhor')).toMatchObject({
      is_active: false,
      deactivated_by_sync: true,
    });
    // A court of our own is never switched off.
    expect((await court(PUNE))?.is_active).toBe(true);
    complexes = full;
    expect((await sync()).totals.reactivated).toBe(1);
    expect((await court('Civil Court, Bhor'))?.is_active).toBe(true);
  });

  it('a state that suddenly loses most of its courts is refused and rolled back', async () => {
    const towns = 'abcdefghijklmnopqrstuvwxyz'.split('');
    const many = towns.map((t, i) =>
      complex('GA', '1', 'North Goa', String(1400000 + i), `Town${t}, Civil Court`),
    );
    complexes = [...complexes, ...many];
    await sync();
    complexes = complexes.filter((c) => !many.includes(c));
    expect((await sync()).totals.failedStates).toBe(1);
    expect((await all()).filter((c) => c.sync_misses > 0 || !c.is_active)).toHaveLength(0);
  });

  it('--state limits the run; one broken state does not stop the others', async () => {
    const goa = await sync(false, { states: ['ga'] });
    expect(goa.states.map((s) => s.state)).toEqual(['Goa']);
    const provider: CourtStructureProvider = {
      ...source(),
      complexes: async (s) => {
        if (s === 'MH') throw new Error('HTTP 500');
        return complexes.filter((c) => c.stateCode === s);
      },
    };
    const report = await runCourtSync({ provider, apply: true });
    expect(report.states.filter((s) => s.error).map((s) => s.state)).toEqual(['Maharashtra']);
    expect(await court('Civil and Criminal Court, Bicholim')).toBeDefined();
  });
});

describe('job courts.sync', () => {
  it('weekly on Sunday 04:00 IST, off by default', () => {
    const job = PERIODIC_JOBS.find((j) => j.name === 'courts.sync')!;
    expect(job.enabled).toBe(false);
    expect(isDue(job, new Date(), null)).toBe(false);
    // Wed 6 Jan 2027 → Sunday 3 Jan 04:00 IST.
    expect(latestSlot(job.schedule, new Date('2027-01-06T10:00:00Z')).toISOString()).toBe(
      '2027-01-02T22:30:00.000Z',
    );
  });
});

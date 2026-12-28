import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import {
  addDaysIso,
  insertDelhiCourt,
  mockCourt,
  offCourt,
  ok,
  setBudget,
} from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { todayIst } from '../../lib/istDate.js';
import { normaliseListing, runCauseListCheck } from './listings.js';

const app = createApp();
const A = 'DLND020047882015';
const B = 'DLND020011112016';
const C = 'DLND020022222017';
const FAR = 'DLND020033332018';

let court: ReturnType<typeof mockCourt>;

const listing = (cnr: string, date = todayIst()) => ({
  cnr,
  hasCauselist: true,
  nextListing: {
    id: 1,
    court: '1',
    listType: 'CRIMINAL',
    listingFor: 'EVIDENCE',
    courtNo: '78',
    date,
    judge: ['Manoj Kumar Prajapati'],
    listingNo: 3,
    courtName: 'PRINCIPAL MAGISTRATE JJB',
  },
});

beforeEach(async () => {
  await resetState();
  court = mockCourt();
  for (const cnr of [A, B, C]) court.setDetail(cnr, { nextHearingDate: todayIst() });
  court.setDetail(FAR, { nextHearingDate: addDaysIso(10) });
  court.on((req) => {
    if (!req.path.endsWith('/causelist/cnr/batch')) return undefined;
    const cnrs = (req.body as { cnrs: string[] }).cnrs;
    return ok(
      cnrs.map((c) => (c === C ? { cnr: c, hasCauselist: false, nextListing: null } : listing(c))),
    );
  });
});
afterAll(() => offCourt());

async function advocate(name = 'Adv Today') {
  const p = await person(app, 'advocate', name);
  await setAdvocateStatus(p.id, 'verified');
  return p;
}
async function link(token: string, cnr: string) {
  const r = await request(app).post('/v1/court-cases/link').set(bearer(token)).send({ cnr });
  expect(r.status).toBe(201);
  return r.body.caseId as string;
}
const batchCalls = () => court.calls.filter((c) => c.path.endsWith('/causelist/cnr/batch'));
const today = (token: string, q = '') =>
  request(app).get(`/v1/court-cases/today${q}`).set(bearer(token));

describe('17-3 my cases today', () => {
  it('06:30 job: one batch for due CNRs, listings shared, push to every linked advocate', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const b = await advocate('Second');
    const caseA = await link(a.token, A);
    await link(b.token, A);
    await link(a.token, C);
    await link(a.token, FAR);
    court.reset();
    court.on((req) =>
      req.path.endsWith('/causelist/cnr/batch')
        ? ok(
            (req.body as { cnrs: string[] }).cnrs.map((c) =>
              c === C ? { cnr: c, hasCauselist: false, nextListing: null } : listing(c),
            ),
          )
        : undefined,
    );

    const job = PERIODIC_JOBS.find((j) => j.name === 'court.cause_list')!;
    expect(job.schedule).toEqual({ kind: 'daily', at: '06:30' });
    const r = await job.run('run' as never);
    expect(r).toMatchObject({ due: 2, checked: 2, listedToday: 1, pushes: 2, stopped: null });
    expect(batchCalls()).toHaveLength(1);
    expect((batchCalls()[0]!.body as { cnrs: string[] }).cnrs.sort()).toEqual([A, C].sort());
    // Charged per distinct CNR: 2 × ₹0.30 PAYG, a job call.
    const row = await db
      .selectFrom('court_api_calls')
      .selectAll()
      .where('endpoint', '=', 'causelist.cnrBatch')
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ trigger: 'job', units: 2, charged: true });
    expect(Number(row.price_paise)).toBe(60);
    const pushes = await db
      .selectFrom('notifications')
      .select(['user_id', 'title', 'body'])
      .where('type', '=', 'court.listed_today')
      .execute();
    expect(pushes.map((p) => p.user_id).sort()).toEqual([a.id, b.id].sort());
    expect(pushes[0]).toMatchObject({
      title: 'Listed today',
      body: 'Court room 78 · Item 3 · Manoj Kumar Prajapati · CRIMINAL',
    });
    // The court hearing of today gets the room + item (it had none).
    const h = await db
      .selectFrom('hearings')
      .select(['courtroom', 'item_no'])
      .where('case_id', '=', caseA)
      .where('date', '=', todayIst())
      .executeTakeFirstOrThrow();
    expect(h).toEqual({ courtroom: '78', item_no: 3 });

    // Same day again: nothing to pay for.
    const again = await runCauseListCheck();
    expect(again).toMatchObject({ due: 0, checked: 0 });
    expect(batchCalls()).toHaveLength(1);

    const res = await today(a.token);
    expect(res.status).toBe(200);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      caseId: caseA,
      cnr: A,
      courtNo: '78',
      listingNo: 3,
      judges: ['Manoj Kumar Prajapati'],
      listType: 'CRIMINAL',
      listingFor: 'EVIDENCE',
      source: 'eCourts (via eCourtsIndia)',
    });
  });

  it('batches of at most N CNRs (100 in production)', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    for (const cnr of [A, B, C]) await link(a.token, cnr);
    const r = await runCauseListCheck(todayIst(), 2);
    expect(r).toMatchObject({ due: 3, checked: 3 });
    expect(batchCalls().map((c) => (c.body as { cnrs: string[] }).cnrs.length)).toEqual([2, 1]);
  });

  it('budget reached → stops (nothing charged, CNRs stay due); provider off → skipped', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    await link(a.token, A);
    await setBudget(150 + 10); // the link used 150: 150 + 30 > 160 → batch refused
    const r = await runCauseListCheck();
    expect(r).toMatchObject({ due: 1, checked: 0, stopped: 'COURT_DATA_BUDGET_REACHED' });
    expect(batchCalls()).toHaveLength(0);
    offCourt();
    try {
      expect(await runCauseListCheck()).toEqual({ skipped: 'provider off' });
    } finally {
      court = mockCourt();
    }
  });

  it('route: own listings only; 401 / client 403 / bad or far date 400', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    await link(a.token, A);
    await runCauseListCheck();
    const other = await advocate('Other');
    expect((await today(other.token)).body.items).toEqual([]);
    expect((await request(app).get('/v1/court-cases/today')).status).toBe(401);
    const client = await person(app, 'client', 'Client');
    expect((await today(client.token)).status).toBe(403);
    expect((await today(a.token, '?date=tomorrow')).status).toBe(400);
    const far = await today(a.token, `?date=${addDaysIso(9)}`);
    expect(far.status).toBe(400);
    expect(far.body.error.details.fields[0].path).toBe('date');
    expect((await today(a.token, `?date=${addDaysIso(1)}`)).body.items).toEqual([]);
  });

  it('normalises odd entries to nothing', () => {
    expect(normaliseListing({ cnr: A, hasCauselist: false, nextListing: null })).toBeNull();
    expect(
      normaliseListing({ cnr: 'bad', hasCauselist: true, nextListing: { date: '2026-01-01' } }),
    ).toBeNull();
    expect(normaliseListing(listing(A, '2026-07-08'))).toMatchObject({
      courtNo: '78',
      listingNo: 3,
      judges: ['Manoj Kumar Prajapati'],
    });
  });
});

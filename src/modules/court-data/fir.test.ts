import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import {
  fail,
  insertDelhiCourt,
  mockCourt,
  offCourt,
  ok,
  setFreePlan,
} from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { firTiming, pollFirFetches } from './fir.js';
import { setCourtFlagsForTests } from './flags.js';

const app = createApp();
const CNR = 'DLND020047882015';
const PDF = Buffer.from('%PDF-1.4\n% fir test\n%%EOF\n');
let court: ReturnType<typeof mockCourt>;

beforeEach(async () => {
  await resetState();
  setCourtFlagsForTests({ firPdf: true });
  firTiming.pollMs = 0;
  await setFreePlan({ linkedCourtCasesMax: 5, firPdfDownloadsPerMonth: 5 });
  court = mockCourt();
  await insertDelhiCourt();
});
afterAll(() => {
  setCourtFlagsForTests({ firPdf: false });
  offCourt();
});

async function linked(name = 'Adv FIR') {
  const a = await person(app, 'advocate', name);
  await setAdvocateStatus(a.id, 'verified');
  const l = await request(app).post('/v1/court-cases/link').set(bearer(a.token)).send({ cnr: CNR });
  return { ...a, caseId: l.body.caseId as string };
}
const pdf = (t: string, id: string) => request(app).get(`/v1/cases/${id}/fir/pdf`).set(bearer(t));
const pdfCalls = () => court.count(/\/fir\/(pdf|firs\/)/);

describe('17-9 FIR PDF', () => {
  it('free lookup; PDF bought once, stored and shared; second advocate served from storage', async () => {
    court.on((req) =>
      /\/fir\/lookup/.test(req.path)
        ? ok({ status: 'AVAILABLE', fir: { firId: 'F1', firNumber: '273', year: 2018 } })
        : /\/fir\/firs\/F1\/pdf/.test(req.path)
          ? { status: 200, json: null, bytes: PDF }
          : undefined,
    );
    const a = await linked();
    const b = await linked('Second');
    const look = await request(app)
      .post(`/v1/cases/${a.caseId}/fir/lookup`)
      .set(bearer(a.token))
      .send({});
    expect(look.status).toBe(200);
    expect(look.body).toMatchObject({ lookupStatus: 'AVAILABLE', stored: false, status: 'none' });
    const first = await pdf(a.token, a.caseId);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      servedFrom: 'provider',
      status: 'ready',
      label: 'FIR true copy (via eCourtsIndia)',
    });
    expect(first.body.url).toContain('/v1/files/');
    const second = await pdf(b.token, b.caseId);
    expect(second.body.servedFrom).toBe('storage');
    expect(pdfCalls()).toBe(1);
    const calls = await db
      .selectFrom('court_api_calls')
      .select(['endpoint', 'charged'])
      .where('endpoint', 'like', 'fir.%')
      .orderBy('created_at')
      .execute();
    expect(calls).toEqual([
      { endpoint: 'fir.lookup', charged: false },
      { endpoint: 'fir.pdf', charged: true },
    ]);
  });

  it('202 → fetching (not charged), job polls the free status, downloads and pushes', async () => {
    let ready = false;
    court.on((req) => {
      if (/\/fir\/pdf$/.test(req.path))
        return ok({ fetchRequestId: 'R1', retryAfterSeconds: 0 }, 202);
      if (/\/fir\/requests\/R1/.test(req.path))
        return ok(
          ready ? { status: 'READY', firId: 'F9' } : { status: 'FETCHING', retryAfterSeconds: 0 },
        );
      if (/\/fir\/firs\/F9\/pdf/.test(req.path)) return { status: 200, json: null, bytes: PDF };
      return undefined;
    });
    const a = await linked();
    const q = await pdf(a.token, a.caseId);
    expect(q.status).toBe(202);
    expect(q.body.status).toBe('fetching');
    await db
      .updateTable('court_firs')
      .set({ next_poll_at: new Date(0) })
      .execute();
    expect(await pollFirFetches()).toEqual({ polled: 1, ready: 0 });
    ready = true;
    await db
      .updateTable('court_firs')
      .set({ next_poll_at: new Date(0) })
      .execute();
    expect(await pollFirFetches()).toEqual({ polled: 1, ready: 1 });
    const pushes = await db
      .selectFrom('notifications')
      .select('user_id')
      .where('type', '=', 'court.fir_ready')
      .execute();
    expect(pushes.map((p) => p.user_id)).toEqual([a.id]);
    expect((await pdf(a.token, a.caseId)).body.servedFrom).toBe('storage');
    const charged = await db
      .selectFrom('court_api_calls')
      .select(['endpoint', 'charged'])
      .where('endpoint', '=', 'fir.pdf')
      .orderBy('created_at')
      .execute();
    expect(charged.map((c) => c.charged)).toEqual([false, true]);
  });

  it('404 → FIR_UNAVAILABLE; flag off 422; plan 402; access 401/403/404; validation', async () => {
    const a = await linked();
    court.on((req) => (/\/fir\/pdf$/.test(req.path) ? fail(404, 'FIR_NOT_FOUND') : undefined));
    const nf = await pdf(a.token, a.caseId);
    expect(nf.status).toBe(422);
    expect(nf.body.error.code).toBe('FIR_UNAVAILABLE');
    setCourtFlagsForTests({ firPdf: false });
    const off = await pdf(a.token, a.caseId);
    expect(off.body.error.code).toBe('COURT_DATA_NOT_ENABLED');
    setCourtFlagsForTests({ firPdf: true });
    await db
      .updateTable('plans')
      .set({
        entitlements: JSON.stringify({
          linkedCourtCasesMax: 5,
          firPdfDownloadsPerMonth: 0,
        }) as never,
      })
      .execute();
    await db.deleteFrom('court_firs').execute();
    expect((await pdf(a.token, a.caseId)).status).toBe(402);
    const other = await person(app, 'advocate', 'Other');
    await setAdvocateStatus(other.id, 'verified');
    expect((await pdf(other.token, a.caseId)).status).toBe(404);
    const client = await person(app, 'client', 'Client FIR');
    expect((await pdf(client.token, a.caseId)).status).toBe(403);
    expect((await request(app).get(`/v1/cases/${a.caseId}/fir/pdf`)).status).toBe(401);
    const bad = await request(app)
      .post(`/v1/cases/${a.caseId}/fir/lookup`)
      .set(bearer(a.token))
      .send({ stationCode: 'bad code!' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fields[0].path).toBe('stationCode');
  });
});

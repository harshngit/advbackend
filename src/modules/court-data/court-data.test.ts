import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin, createTestAdmin } from '../../../tests/helpers/admin.js';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import {
  addDaysIso,
  fail,
  insertDelhiCourt,
  mockCourt,
  offCourt,
  ok,
  setBudget,
  setFreePlan,
  spendToday,
} from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { saveEstablishment } from './match.js';
import {
  assertAllowed,
  CourtEndpointBlockedError,
  matchesAnyEndpoint,
  paths,
} from './provider/endpoints.js';
import { SETTING_DEFAULTS } from './settings.js';
import { normaliseCaseDetail } from './snapshot.js';
import { nextSyncAt } from './snapshots.js';
import { processPendingRefreshes, requestDueRefreshes, runCourtAutoSync } from './sync.job.js';

const app = createApp();
const CNR = 'DLND020047882015';
const CNR2 = 'DLND020011112016';

let court: ReturnType<typeof mockCourt>;

beforeEach(async () => {
  await resetState();
  court = mockCourt();
});
afterAll(() => offCourt());

async function advocate(name = 'Adv Court') {
  const p = await person(app, 'advocate', name);
  await setAdvocateStatus(p.id, 'verified');
  return p;
}
const post = (token: string, path: string, body: object = {}) =>
  request(app).post(path).set(bearer(token)).send(body);
const get = (token: string, path: string) => request(app).get(path).set(bearer(token));
const detailCalls = () => court.count(/^GET \/api\/partner\/case\/[A-Z0-9]{16}$/);
const callRows = () => db.selectFrom('court_api_calls').selectAll().orderBy('created_at').execute();
const paths_ = (res: request.Response): string[] =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

const SETTINGS = {
  dailyBudgetPaise: 10000,
  jobSharePct: 60,
  refreshCooldownHours: 6,
  ...SETTING_DEFAULTS,
  orderPdfSource: 'order-md' as const,
};

// --- The gate: allowlist ---------------------------------------------------------------------
describe('gate allowlist', () => {
  it('never allows legal-check, electoral, v1 search or FIR catalog', () => {
    for (const [m, p] of [
      ['GET', '/api/partner/legal-check'],
      ['POST', '/api/partner/legal-check/person'],
      ['GET', '/api/partner/electoral/search'],
      ['POST', `/api/partner/case/${CNR}/order-md/order-1.pdf`],
      ['GET', '/api/partner/search'],
      ['GET', '/api/partner/fir/catalog'],
      ['GET', '/api/partner/fir/states/MH'],
      ['GET', '/api/partner/case/DLND02/../legal-check'],
    ] as const) {
      expect(matchesAnyEndpoint(m, p)).toBe(false);
    }
    expect(matchesAnyEndpoint('GET', paths.caseDetail(CNR))).toBe(true);
    // order-md (17-2 certified PDF) only through its own key.
    expect(() => assertAllowed('order.md', 'GET', paths.orderMd(CNR, 'order-1.pdf'))).not.toThrow();
    expect(() => assertAllowed('order.pdf', 'GET', paths.orderMd(CNR, 'order-1.pdf'))).toThrow(
      CourtEndpointBlockedError,
    );
    // Wrong method, flag off, wrong key → refused.
    expect(() => assertAllowed('case.detail', 'POST', paths.caseDetail(CNR))).toThrow(
      CourtEndpointBlockedError,
    );
    expect(() => assertAllowed('order.ai', 'GET', paths.orderAi(CNR, 'order-1.pdf'))).toThrow(
      CourtEndpointBlockedError,
    );
    expect(() => assertAllowed('fir.lookup', 'GET', paths.firLookup())).toThrow(
      CourtEndpointBlockedError,
    );
    expect(() => paths.orderPdf(CNR, '../x')).toThrow(CourtEndpointBlockedError);
  });

  it('only the gate imports the provider transport', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const full = join(dir, f);
        if (statSync(full).isDirectory()) walk(full);
        else if (f.endsWith('.ts') && !f.endsWith('.test.ts')) {
          const src = readFileSync(full, 'utf8');
          // Value imports only (`import type` of its interfaces is fine).
          if (/^import (?!type )[^;]*from '[^']*transport\.js'/m.test(src)) offenders.push(full);
        }
      }
    };
    walk(join(process.cwd(), 'src'));
    expect(offenders.map((o) => o.replace(/\\/g, '/').split('/src/')[1])).toEqual([
      'modules/court-data/provider/gate.ts',
    ]);
  });
});

// --- Pure parts --------------------------------------------------------------------------------
describe('normalise + schedule', () => {
  it('parties are strings, title is "P vs R", orders use orderUrl', async () => {
    const { caseDetail } = await import('../../../tests/helpers/court.js');
    const d = normaliseCaseDetail(CNR, caseDetail(CNR));
    expect(d.title).toBe('ALPHA KUMAR vs BETA SINGH + 1 others');
    expect(d.establishmentCode).toBe('DLND02');
    expect(d.orders).toEqual([
      { kind: 'interim', date: '2017-10-27', title: 'COPY OF ORDER', filename: 'order-1.pdf' },
    ]);
    expect(d.firDetails?.policeStation).toBe('Central');
  });

  it('sync frequency: tomorrow daily, ≤7 days every 2, else weekly, disposed monthly × 3', async () => {
    const { caseDetail } = await import('../../../tests/helpers/court.js');
    const now = new Date();
    const days = (d: Date | null) =>
      d ? Math.round((d.getTime() - now.getTime()) / 86_400_000) : null;
    const at = (o: Record<string, unknown>, disposedAt: Date | null = null) =>
      days(nextSyncAt(normaliseCaseDetail(CNR, caseDetail(CNR, o)), disposedAt, SETTINGS, now));
    expect(at({ nextHearingDate: addDaysIso(1) })).toBe(1);
    expect(at({ nextHearingDate: addDaysIso(5) })).toBe(2);
    expect(at({ nextHearingDate: addDaysIso(20) })).toBe(7);
    expect(at({ nextHearingDate: null })).toBe(7);
    expect(at({ caseStatus: 'DISPOSED' }, now)).toBe(30);
    expect(at({ caseStatus: 'DISPOSED' }, new Date(now.getTime() - 80 * 86_400_000))).toBeNull();
  });
});

// --- Lookup / link -----------------------------------------------------------------------------
describe('lookup + link', () => {
  it('lookup: one paid call, court matched, source label; a second advocate pays nothing', async () => {
    const courtId = await insertDelhiCourt();
    const a = await advocate();
    const res = await post(a.token, '/v1/court-cases/lookup', { cnr: 'dlnd0200-4788-2015' });
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('eCourts (via eCourtsIndia)');
    expect(res.body.court.status).toBe('matched');
    expect(res.body.court.court.id).toBe(courtId);
    expect(res.body.fromCourt.title).toBe('ALPHA KUMAR vs BETA SINGH + 1 others');
    expect(typeof res.body.lastSyncedAt).toBe('string');
    expect(detailCalls()).toBe(1);
    const [row] = await callRows();
    expect(row).toMatchObject({ endpoint: 'case.detail', charged: true, http_status: 200 });
    expect(Number(row!.price_paise)).toBe(150); // PAYG ₹1.50
    expect(row!.request_id).toMatch(/^req-/);

    const b = await advocate('Second');
    const again = await post(b.token, '/v1/court-cases/lookup', { cnr: CNR });
    expect(again.status).toBe(200);
    expect(detailCalls()).toBe(1); // shared snapshot, no new paid call
    expect((await callRows()).filter((r) => r.served_from === 'cache')).toHaveLength(1);
    expect(Number((await spendToday())!.charged_paise)).toBe(150);
  });

  it('5 parallel lookups of a new CNR → exactly 1 provider call', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    court.setDelay(150);
    const all = await Promise.all(
      Array.from({ length: 5 }, () => post(a.token, '/v1/court-cases/lookup', { cnr: CNR })),
    );
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(detailCalls()).toBe(1);
  });

  it('link: new case from court data, court hearing + watch; advocate data apart', async () => {
    const courtId = await insertDelhiCourt();
    const a = await advocate();
    const res = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    expect(res.status).toBe(201);
    const c = await db
      .selectFrom('cases')
      .selectAll()
      .where('id', '=', res.body.caseId)
      .executeTakeFirstOrThrow();
    expect(c).toMatchObject({
      title: 'ALPHA KUMAR vs BETA SINGH + 1 others',
      cnr: CNR,
      court_id: courtId,
      case_no: '24807/2016',
      judge: 'Chief Metropolitan Magistrate',
      opponent: 'BETA SINGH',
      case_type: 'criminal',
    });
    const hearings = await db
      .selectFrom('hearings')
      .selectAll()
      .where('case_id', '=', c.id)
      .execute();
    expect(hearings).toHaveLength(1);
    expect(hearings[0]).toMatchObject({
      date: addDaysIso(10),
      source: 'court',
      court_key: `next:${addDaysIso(10)}`,
    });
    const reminders = await db
      .selectFrom('reminders')
      .select('id')
      .where('source_id', '=', hearings[0]!.id)
      .execute();
    expect(reminders.length).toBeGreaterThan(0);
    const detail = await get(a.token, `/v1/cases/${c.id}/hearings`);
    expect(detail.body.items[0].source).toBe('court');
    const cd = await get(a.token, `/v1/cases/${c.id}/court-data`);
    expect(cd.status).toBe(200);
    expect(cd.body.fromCourt.nextHearingDate).toBe(addDaysIso(10));
    expect(cd.body.nextSyncAt).not.toBeNull();
    expect(detailCalls()).toBe(1);
  });

  it('unsure court → 409 COURT_MATCH_NEEDED with candidates; the pick is remembered', async () => {
    const x = await insertDelhiCourt('Saket District Court Complex');
    await insertDelhiCourt('Tis Hazari Courts');
    const a = await advocate();
    const res = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COURT_MATCH_NEEDED');
    expect(res.body.error.details.candidates.length).toBeGreaterThan(0);
    const picked = await post(a.token, '/v1/court-cases/link', { cnr: CNR, courtId: x });
    expect(picked.status).toBe(201);
    const est = await db.selectFrom('court_establishments').selectAll().executeTakeFirstOrThrow();
    expect(est).toMatchObject({ code: 'DLND02', court_id: x, source: 'advocate' });
    // Same CNR prefix → no question next time.
    const next = await post(a.token, '/v1/court-cases/link', { cnr: CNR2 });
    expect(next.status).toBe(201);
    expect(detailCalls()).toBe(2); // one per CNR; the 409 reused the first snapshot
  });

  it('attach to an existing case fills only empty fields', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const made = await post(a.token, '/v1/cases', {
      title: 'My own title',
      type: 'civil',
      judge: 'Typed by me',
    });
    const res = await post(a.token, `/v1/cases/${made.body.id}/court-link`, { cnr: CNR });
    expect(res.status).toBe(201);
    const c = await db
      .selectFrom('cases')
      .selectAll()
      .where('id', '=', made.body.id)
      .executeTakeFirstOrThrow();
    expect(c).toMatchObject({
      title: 'My own title',
      judge: 'Typed by me',
      case_type: 'civil',
      cnr: CNR,
      case_no: '24807/2016',
      opponent: 'BETA SINGH',
    });
    const twice = await post(a.token, `/v1/cases/${made.body.id}/court-link`, { cnr: CNR });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('COURT_LINK_EXISTS');

    const other = await post(a.token, '/v1/cases', {
      title: 'Other',
      type: 'civil',
      cnr: 'MHPU010011872025',
    });
    const mismatch = await post(a.token, `/v1/cases/${other.body.id}/court-link`, { cnr: CNR2 });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe('COURT_LINK_EXISTS');
  });

  it('a manual hearing on the court date is kept, not duplicated', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const made = await post(a.token, '/v1/cases', { title: 'T', type: 'civil' });
    await post(a.token, `/v1/cases/${made.body.id}/hearings`, {
      date: addDaysIso(10),
      purpose: 'Mine',
    });
    await post(a.token, `/v1/cases/${made.body.id}/court-link`, { cnr: CNR });
    const hs = await db
      .selectFrom('hearings')
      .selectAll()
      .where('case_id', '=', made.body.id)
      .execute();
    expect(hs).toHaveLength(1);
    expect(hs[0]).toMatchObject({ purpose: 'Mine', source: 'manual' });
  });

  it('validation, roles, other advocate, signed out', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const bad = await post(a.token, '/v1/court-cases/lookup', { cnr: 'DLND02004788201' });
    expect(bad.status).toBe(400);
    expect(paths_(bad)).toEqual(['cnr']);
    const digitsOnly = await post(a.token, '/v1/court-cases/lookup', { cnr: '1234567890123456' });
    expect(digitsOnly.status).toBe(400);

    const client = await person(app, 'client');
    expect((await post(client.token, '/v1/court-cases/lookup', { cnr: CNR })).status).toBe(403);
    const unverified = await person(app, 'advocate');
    const u = await post(unverified.token, '/v1/court-cases/lookup', { cnr: CNR });
    expect(u.status).toBe(403);
    expect(u.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    expect((await request(app).post('/v1/court-cases/lookup').send({ cnr: CNR })).status).toBe(401);

    const linked = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    const b = await advocate('Other');
    const id = linked.body.caseId as string;
    expect((await get(b.token, `/v1/cases/${id}/court-data`)).status).toBe(404);
    expect((await post(b.token, `/v1/cases/${id}/court-data/refresh`)).status).toBe(404);
    expect((await post(b.token, `/v1/cases/${id}/court-link`, { cnr: CNR })).status).toBe(404);
    expect(
      (await request(app).delete(`/v1/cases/${id}/court-link`).set(bearer(b.token))).status,
    ).toBe(404);
    expect(detailCalls()).toBe(1);
  });

  it('unlink: case + hearings stay; the CNR is no longer synced', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const linked = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    const del = await request(app)
      .delete(`/v1/cases/${linked.body.caseId}/court-link`)
      .set(bearer(a.token));
    expect(del.status).toBe(204);
    expect((await get(a.token, `/v1/cases/${linked.body.caseId}/court-data`)).status).toBe(404);
    expect(await db.selectFrom('hearings').select('id').execute()).toHaveLength(1);
    const snap = await db.selectFrom('court_case_snapshots').selectAll().executeTakeFirstOrThrow();
    expect(snap.next_sync_at).toBeNull();
    // Re-link the same CNR (UNIQUE advocate + cnr row reused) → served from the snapshot.
    const again = await post(a.token, `/v1/cases/${linked.body.caseId}/court-link`, { cnr: CNR });
    expect(again.status).toBe(201);
    expect(detailCalls()).toBe(1);
  });

  it('provider off → 422 COURT_DATA_NOT_ENABLED; saved court data still served', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const linked = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    offCourt();
    const look = await post(a.token, '/v1/court-cases/lookup', { cnr: CNR2 });
    expect(look.status).toBe(422);
    expect(look.body.error.code).toBe('COURT_DATA_NOT_ENABLED');
    expect((await get(a.token, `/v1/cases/${linked.body.caseId}/court-data`)).status).toBe(200);
    court = mockCourt();
  });

  it('CNR not found → 422 CNR_NOT_FOUND and nothing charged', async () => {
    const a = await advocate();
    court.on(() => fail(404, 'CNR_NOT_FOUND'));
    const res = await post(a.token, '/v1/court-cases/lookup', { cnr: CNR });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CNR_NOT_FOUND');
    const [row] = await callRows();
    expect(row).toMatchObject({ charged: false, http_status: 404 });
    expect(Number(row!.price_paise)).toBe(0);
    expect(Number((await spendToday())!.committed_paise)).toBe(0);
  });

  it('plan limits: linkedCourtCasesMax and courtRefreshesPerMonth (402, no paid call)', async () => {
    await insertDelhiCourt();
    await setFreePlan({ linkedCourtCasesMax: 1, courtRefreshesPerMonth: 0 });
    const a = await advocate();
    const first = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    expect(first.status).toBe(201);
    const second = await post(a.token, '/v1/court-cases/lookup', { cnr: CNR2 });
    expect(second.status).toBe(402);
    expect(second.body.error.details.feature).toBe('linkedCourtCasesMax');
    const refresh = await post(a.token, `/v1/cases/${first.body.caseId}/court-data/refresh`);
    expect(refresh.status).toBe(402);
    expect(refresh.body.error.details.feature).toBe('courtRefreshesPerMonth');
    expect(court.count(/refresh/)).toBe(0);
    expect(detailCalls()).toBe(1);
  });
});

// --- Budget ------------------------------------------------------------------------------------
describe('daily budget', () => {
  it('cap reached → 503 COURT_DATA_BUDGET_REACHED {resetsAt}; cached data 200; alerts once', async () => {
    await createTestAdmin(['super']);
    await insertDelhiCourt();
    await setBudget(180);
    const a = await advocate();
    const linked = await post(a.token, '/v1/court-cases/link', { cnr: CNR }); // 150 of 180 = 83 %
    expect(linked.status).toBe(201);
    for (let i = 0; i < 2; i += 1) {
      const res = await post(a.token, '/v1/court-cases/lookup', { cnr: CNR2 });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('COURT_DATA_BUDGET_REACHED');
      expect(Date.parse(res.body.error.details.resetsAt)).toBeGreaterThan(Date.now());
      expect(res.headers['retry-after']).toBeDefined();
    }
    expect((await get(a.token, `/v1/cases/${linked.body.caseId}/court-data`)).status).toBe(200);
    expect(detailCalls()).toBe(1);
    const alerts = await db
      .selectFrom('admin_notifications')
      .select('title')
      .where('type', '=', 'court_data.budget')
      .execute();
    expect(alerts.map((x) => x.title).sort()).toEqual([
      'Court data: 80% of the daily budget used',
      'Court data: daily budget reached, paid calls paused until midnight',
    ]);
  });

  it('not charged (500, 524, network) → reservation refunded', async () => {
    const a = await advocate();
    for (const status of [500, 524, 0]) {
      court.reset();
      court.on(() => (status === 0 ? { status: 0, json: null } : fail(status)));
      const res = await post(a.token, '/v1/court-cases/lookup', { cnr: CNR });
      expect(res.status).toBe(502);
    }
    const day = await spendToday();
    expect(Number(day!.committed_paise)).toBe(0);
    expect(Number(day!.charged_paise)).toBe(0);
    expect((await callRows()).every((r) => !r.charged)).toBe(true);
  });

  it('jobs use at most their share; taps can use the rest', async () => {
    await insertDelhiCourt();
    await setBudget(1000, 10); // job cap ₹1.00
    const a = await advocate();
    const linked = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    expect(linked.status).toBe(201);
    await db
      .updateTable('court_case_snapshots')
      .set({ next_sync_at: new Date(Date.now() - 1000) })
      .execute();
    // Single refresh = 15 paise ≤ 100 → allowed for the job.
    expect(await requestDueRefreshes()).toEqual({ requested: 1 });
    await db
      .updateTable('court_case_snapshots')
      .set({ refresh_status: 'none', next_sync_at: new Date(Date.now() - 1000) })
      .execute();
    await setBudget(1000, 0); // jobs get nothing now
    const report = await runCourtAutoSync();
    expect(report.paused).toMatch(/budget/);
    // A tap still works.
    expect((await post(a.token, '/v1/court-cases/lookup', { cnr: CNR2 })).status).toBe(200);
  });
});

// --- Refresh + auto-sync -------------------------------------------------------------------------
describe('refresh + auto-sync', () => {
  async function linkedCase() {
    await insertDelhiCourt();
    const a = await advocate();
    const res = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    return { a, caseId: res.body.caseId as string };
  }

  it('Refresh now: one paid refresh; inside the cooldown no call for anyone', async () => {
    const { a, caseId } = await linkedCase();
    const r1 = await post(a.token, `/v1/cases/${caseId}/court-data/refresh`);
    expect(r1.status).toBe(200);
    expect(r1.body.refresh).toBe('queued');
    expect(court.count(/POST .*\/refresh$/)).toBe(1);
    const r2 = await post(a.token, `/v1/cases/${caseId}/court-data/refresh`);
    expect(r2.body.refresh).toBe('pending');

    await db.updateTable('court_case_snapshots').set({ refresh_status: 'completed' }).execute();
    const b = await advocate('B');
    const theirs = await post(b.token, '/v1/court-cases/link', { cnr: CNR });
    const r3 = await post(b.token, `/v1/cases/${theirs.body.caseId}/court-data/refresh`);
    expect(r3.body.refresh).toBe('cooldown');
    expect(typeof r3.body.lastSyncedAt).toBe('string');
    expect(typeof r3.body.nextRefreshAt).toBe('string');
    expect(court.count(/POST .*\/refresh$/)).toBe(1);
    expect(detailCalls()).toBe(1);
  });

  it('completed refresh → Case Detail → new hearing + push; PENDING is never paid again', async () => {
    const { a, caseId } = await linkedCase();
    await post(a.token, `/v1/cases/${caseId}/court-data/refresh`);
    await db
      .updateTable('court_case_snapshots')
      .set({ refresh_requested_at: new Date(Date.now() - 60_000) })
      .execute();
    // PENDING: no detail call, nothing re-requested.
    court.on((req) =>
      req.path.endsWith('bulk-refresh-status')
        ? ok({ results: [{ cnr: CNR, status: 'PENDING', completedAt: null, refunded: false }] })
        : undefined,
    );
    expect((await processPendingRefreshes()).stillPending).toBe(1);
    await db
      .updateTable('court_case_snapshots')
      .set({ next_sync_at: new Date(Date.now() - 1000) })
      .execute();
    expect(await requestDueRefreshes()).toEqual({ requested: 0 });
    expect(detailCalls()).toBe(1);

    court.reset();
    court.setDetail(CNR, { nextHearingDate: addDaysIso(3) });
    const r = await processPendingRefreshes();
    expect(r).toMatchObject({ completed: 1, fetched: 1, changed: 1 });
    expect(detailCalls()).toBe(1);
    const hs = await db
      .selectFrom('hearings')
      .selectAll()
      .where('case_id', '=', caseId)
      .orderBy('date')
      .execute();
    // The court moved the date: the old court-made one is removed, the new one added.
    expect(hs.map((h) => h.date)).toEqual([addDaysIso(3)]);
    const pushes = await db
      .selectFrom('notifications')
      .select('type')
      .where('user_id', '=', a.id)
      .where('type', '=', 'cnr.updated')
      .execute();
    expect(pushes).toHaveLength(1);
  });

  it('auto-sync picks only due, still-linked CNRs; bulk FAILED + refunded is given back', async () => {
    await insertDelhiCourt();
    const a = await advocate();
    const one = await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    await post(a.token, '/v1/court-cases/link', { cnr: CNR2 });
    const third = 'DLND020099992017';
    const l3 = await post(a.token, '/v1/court-cases/link', { cnr: third });
    await request(app).delete(`/v1/cases/${l3.body.caseId}/court-link`).set(bearer(a.token));
    await db
      .updateTable('court_case_snapshots')
      .set({ next_sync_at: new Date(Date.now() - 1000) })
      .execute();
    expect(await requestDueRefreshes()).toEqual({ requested: 2 });
    const bulk = court.calls.find((c) => c.path.endsWith('/case/bulk-refresh'));
    expect((bulk!.body as { cnrs: string[] }).cnrs.sort()).toEqual([CNR2, CNR].sort());
    const before = Number((await spendToday())!.charged_paise);

    await db
      .updateTable('court_case_snapshots')
      .set({ refresh_requested_at: new Date(Date.now() - 60_000) })
      .execute();
    court.on((req) =>
      req.path.endsWith('bulk-refresh-status')
        ? ok({
            results: [
              { cnr: CNR, status: 'FAILED', failureReason: 'TIMEOUT', refunded: true },
              { cnr: CNR2, status: 'FAILED', failureReason: 'TIMEOUT', refunded: false },
            ],
          })
        : undefined,
    );
    expect((await processPendingRefreshes()).failed).toBe(2);
    expect(Number((await spendToday())!.charged_paise)).toBe(before - 15);
    expect(one.status).toBe(201);
  });
});

// --- Admin -------------------------------------------------------------------------------------
describe('admin', () => {
  it('usage + settings (super only, audited); mappings (admin wins over auto/advocate)', async () => {
    const x = await insertDelhiCourt();
    const y = await insertDelhiCourt('Other Court Name');
    const a = await advocate();
    await post(a.token, '/v1/court-cases/link', { cnr: CNR });
    const sup = await signedInAdmin(app, ['super']);
    const mod = await signedInAdmin(app, ['moderator']);
    const usage = await request(app).get('/v1/admin/court-data/usage').set(bearer(sup.accessToken));
    expect(usage.status).toBe(200);
    expect(usage.body.today.spentPaise).toBe(150);
    expect(usage.body.budget.capPaise).toBe(10000);
    expect(usage.body.topUsers[0]).toMatchObject({ userId: a.id, paidTaps: 1, paise: 150 });
    expect(
      (await request(app).get('/v1/admin/court-data/usage').set(bearer(mod.accessToken))).status,
    ).toBe(403);
    expect((await request(app).get('/v1/admin/court-data/usage').set(bearer(a.token))).status).toBe(
      401,
    );

    const put = await request(app)
      .put('/v1/admin/court-data/settings')
      .set(bearer(sup.accessToken))
      .send({ dailyBudgetPaise: 5000, refreshCooldownHours: 12 });
    expect(put.status).toBe(200);
    expect(put.body.effective).toMatchObject({ dailyBudgetPaise: 5000, refreshCooldownHours: 12 });
    const bad = await request(app)
      .put('/v1/admin/court-data/settings')
      .set(bearer(sup.accessToken))
      .send({ jobSharePct: 101 });
    expect(bad.status).toBe(400);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('action', 'like', 'court_data.%')
      .execute();
    expect(audit.map((r) => r.action)).toEqual(['court_data.settings_update']);

    const list = await request(app)
      .get('/v1/admin/court-establishments')
      .set(bearer(mod.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.items[0]).toMatchObject({ code: 'DLND02', source: 'auto', court: { id: x } });
    const set = await request(app)
      .put('/v1/admin/court-establishments/DLND02')
      .set(bearer(mod.accessToken))
      .send({ courtId: y });
    expect(set.status).toBe(200);
    // An advocate pick / auto match never overwrites the admin's mapping.
    const d = normaliseCaseDetail(
      CNR,
      (await import('../../../tests/helpers/court.js')).caseDetail(CNR),
    );
    await saveEstablishment(db, d, x, 'advocate');
    await saveEstablishment(db, d, x, 'auto');
    const est = await db.selectFrom('court_establishments').selectAll().executeTakeFirstOrThrow();
    expect(est).toMatchObject({ court_id: y, source: 'admin' });
  });
});

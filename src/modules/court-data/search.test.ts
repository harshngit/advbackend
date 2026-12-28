import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { fail, mockCourt, offCourt, ok, setFreePlan } from '../../../tests/helpers/court.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { normaliseQuery } from './search.js';

const app = createApp();
const CNR = 'DLHC010001232024';
let court: ReturnType<typeof mockCourt>;

const results = (n = 1, page = 1, total = 25) =>
  ok({
    results: Array.from({ length: n }, (_, i) => ({
      cnr: i === 0 ? CNR : `DLHC0100012${String(i).padStart(3, '0')}2024`,
      caseType: 'RFA',
      caseStatus: 'PENDING',
      filingDate: '2024-01-15',
      nextHearingDate: '2026-03-15',
      judges: ['Justice A.K. Sharma'],
      petitioners: ['ABC Private Limited'],
      respondents: ['XYZ Corporation'],
      petitionerAdvocates: ['Adv. Rahul Sharma'],
      courtCode: 'DLHC01',
      registrationNumber: '456/2005',
    })),
    totalHits: total,
    page,
    pageSize: 20,
    facetMode: 'counted',
    facets: {},
    enumDescriptions: {
      enumLookup: {
        caseType: { RFA: 'Regular First Appeal' },
        courtCode: { DLHC01: 'Delhi High Court' },
      },
    },
  });

beforeEach(async () => {
  await resetState();
  court = mockCourt();
  court.on((req) =>
    req.path.endsWith('/v2/search') ? results(1, Number(req.query?.page ?? 1)) : undefined,
  );
  court.on((req) =>
    req.path.endsWith('/v2/facets/search')
      ? {
          status: 200,
          json: {
            q: req.query?.q,
            catalogVersion: 'v1',
            groups: [
              {
                field: 'districtCode',
                label: 'District',
                total: 1,
                options: [
                  { value: '25', label: 'Pune', key: 'MH/25', parents: { stateCode: 'MH' } },
                ],
              },
              { field: 'judge', options: [{ value: 'x', label: 'x' }] },
            ],
          },
        }
      : undefined,
  );
});
afterAll(() => offCourt());

async function advocate(name = 'Adv Search') {
  const p = await person(app, 'advocate', name);
  await setAdvocateStatus(p.id, 'verified');
  return p;
}
const search = (token: string, q: string) =>
  request(app).get(`/v1/court-cases/search?${q}`).set(bearer(token));
const searchCalls = () => court.calls.filter((c) => c.path.endsWith('/v2/search'));

describe('17-5 find my cases (search v2)', () => {
  it('one paid search, cached 24 h for everyone per normalised query; not counted twice', async () => {
    const a = await advocate();
    const b = await advocate('Other');
    const r = await search(a.token, 'advocate=Rahul%20Sharma&courtCode=dlhc01&filingYear=2024');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      cached: false,
      totalHits: 25,
      source: 'eCourts (via eCourtsIndia)',
    });
    expect(r.body.items[0]).toMatchObject({
      cnr: CNR,
      title: 'ABC Private Limited vs XYZ Corporation',
      caseTypeLabel: 'Regular First Appeal',
      courtName: 'Delhi High Court',
      existingCaseId: null,
    });
    expect(searchCalls()).toHaveLength(1);
    expect(searchCalls()[0]!.query).toMatchObject({
      advocates: 'rahul sharma',
      courtCodes: 'DLHC01',
      filingDateFrom: '2024-01-01',
      filingDateTo: '2024-12-31',
      pageSize: 20,
      page: 1,
    });
    expect(r.body.nextCursor).toEqual(expect.any(String));
    // Same search, other spelling / spacing, another advocate → our copy, free.
    const again = await search(
      b.token,
      'advocate=%20%20RAHUL%20%20sharma&courtCode=DLHC01&filingYear=2024',
    );
    expect(again.status).toBe(200);
    expect(again.body.cached).toBe(true);
    expect(searchCalls()).toHaveLength(1);
    const paid = await db
      .selectFrom('court_api_calls')
      .select(['user_id', 'served_from', 'price_paise'])
      .where('endpoint', '=', 'search.v2')
      .execute();
    expect(paid.filter((p) => p.served_from === 'provider')).toHaveLength(1);
    expect(Number(paid.find((p) => p.served_from === 'provider')!.price_paise)).toBe(60);

    // Page 2 is its own (paid) query; older than 24 h → paid again.
    const p2 = await search(
      a.token,
      `advocate=Rahul%20Sharma&courtCode=DLHC01&filingYear=2024&cursor=${r.body.nextCursor}`,
    );
    expect(p2.status).toBe(200);
    expect(searchCalls().at(-1)!.query).toMatchObject({ page: 2 });
    await db
      .updateTable('court_search_cache')
      .set({ fetched_at: sql<Date>`now() - interval '25 hours'` })
      .execute();
    await search(b.token, 'advocate=Rahul%20Sharma&courtCode=DLHC01&filingYear=2024');
    expect(searchCalls()).toHaveLength(3);
  });

  it('marks results the advocate already has; 5 parallel → 1 call', async () => {
    const a = await advocate();
    await request(app)
      .post('/v1/cases')
      .set(bearer(a.token))
      .send({ title: 'Mine', type: 'civil', cnr: CNR });
    court.setDelay(100);
    const all = await Promise.all(Array.from({ length: 5 }, () => search(a.token, 'party=ABC')));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(searchCalls()).toHaveLength(1);
    expect(all[0]!.body.items[0].existingCaseId).toEqual(expect.any(String));
  });

  it('plan limit counts only paid searches (402 before the call)', async () => {
    await setFreePlan({ courtCaseSearchesPerMonth: 1 });
    const a = await advocate();
    expect((await search(a.token, 'party=ABC')).status).toBe(200);
    expect((await search(a.token, 'party=abc')).status).toBe(200); // cached, free
    const over = await search(a.token, 'party=XYZ');
    expect(over.status).toBe(402);
    expect(over.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(searchCalls()).toHaveLength(1);
  });

  it('validation; provider 400 → 400 on the filter; 500 → 502 not charged', async () => {
    const a = await advocate();
    const none = await search(a.token, 'status=PENDING');
    expect(none.status).toBe(400);
    expect(none.body.error.details.fields.map((f: { path: string }) => f.path)).toEqual([
      'advocate',
    ]);
    expect((await search(a.token, 'party=A')).status).toBe(400);
    expect((await search(a.token, 'party=ABC&courtCode=DL-HC')).status).toBe(400);
    expect((await search(a.token, 'party=ABC&cursor=xyz')).status).toBe(400);
    expect((await search(a.token, 'party=ABC&extra=1')).status).toBe(400);
    court.on((req) =>
      req.query?.litigants === 'bad code' ? fail(400, 'INVALID_PARAM') : undefined,
    );
    expect((await search(a.token, 'party=bad%20code')).status).toBe(400);
    court.on((req) => (req.query?.litigants === 'boom' ? fail(500, 'INTERNAL_ERROR') : undefined));
    const boom = await search(a.token, 'party=boom');
    expect(boom.status).toBe(502);
    const rows = await db
      .selectFrom('court_api_calls')
      .select(['charged'])
      .where('endpoint', '=', 'search.v2')
      .execute();
    expect(rows.every((r) => r.charged === false)).toBe(true);
  });

  it('filters: free facet search, only court / state / district options, cached', async () => {
    const a = await advocate();
    const r = await request(app).get('/v1/court-cases/search/filters?q=pune').set(bearer(a.token));
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([
      { field: 'districtCode', value: '25', label: 'Pune', key: 'MH/25', stateCode: 'MH' },
    ]);
    await request(app).get('/v1/court-cases/search/filters?q=PUNE').set(bearer(a.token));
    expect(court.count(/facets\/search/)).toBe(1);
    const row = await db
      .selectFrom('court_api_calls')
      .selectAll()
      .where('endpoint', '=', 'facets.search')
      .executeTakeFirstOrThrow();
    expect(Number(row.price_paise)).toBe(0);
    expect(
      (await request(app).get('/v1/court-cases/search/filters?q=p').set(bearer(a.token))).status,
    ).toBe(400);
  });

  it('401 / client 403; cache purge job after 7 days', async () => {
    expect((await request(app).get('/v1/court-cases/search?party=ABC')).status).toBe(401);
    const client = await person(app, 'client', 'Client S');
    expect((await search(client.token, 'party=ABC')).status).toBe(403);
    const a = await advocate();
    await search(a.token, 'party=ABC');
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.court_search_cache')!;
    expect(await job.run('report')).toEqual({ wouldDelete: 0 });
    await db
      .updateTable('court_search_cache')
      .set({ fetched_at: sql<Date>`now() - interval '8 days'` })
      .execute();
    expect(await job.run('delete')).toEqual({ deleted: 1 });
  });

  it('normalises case and spaces, keys sorted', () => {
    const a = normaliseQuery({ party: ' ABC  ltd ', advocate: 'X Y' }, 1);
    const b = normaliseQuery({ advocate: 'x  y', party: 'abc ltd' }, 1);
    expect(a.hash).toBe(b.hash);
    expect(normaliseQuery({ party: 'abc ltd' }, 2).hash).not.toBe(a.hash);
  });
});

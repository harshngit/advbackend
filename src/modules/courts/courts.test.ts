import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { courtDayStatus, courtNextWorkingDay } from './courts.calendar.js';

const app = createApp();
let token: string;

async function court(values: {
  name: string;
  kind: string;
  state: string;
  district?: string;
  city?: string;
  parent?: string;
  website?: string;
  causeList?: string;
  rule?: string;
  subRule?: string;
  active?: boolean;
  lat?: number;
  lng?: number;
}) {
  const row = await db
    .insertInto('courts')
    .values({
      name: values.name,
      kind: values.kind,
      state: values.state,
      district: values.district ?? null,
      city: values.city ?? null,
      parent_court_id: values.parent ?? null,
      website_url: values.website ?? null,
      cause_list_url: values.causeList ?? null,
      saturday_rule: values.rule ?? 'unknown',
      subordinate_saturday_rule: values.subRule ?? 'unknown',
      is_active: values.active ?? true,
      location:
        values.lat !== undefined
          ? sql<string>`ST_SetSRID(ST_MakePoint(${values.lng}, ${values.lat}), 4326)::geography`
          : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

async function holiday(values: {
  date: string;
  name: string;
  endDate?: string;
  kind?: string;
  state?: string;
  courtId?: string;
  appliesTo?: string;
  filingOpen?: boolean;
}) {
  await db
    .insertInto('court_holidays')
    .values({
      date: values.date,
      end_date: values.endDate ?? null,
      name: values.name,
      kind: values.kind ?? 'holiday',
      state: values.state ?? null,
      court_id: values.courtId ?? null,
      applies_to: values.appliesTo ?? 'all',
      filing_open: values.filingOpen ?? null,
    })
    .execute();
}

let ids: {
  sc: string;
  bhc: string;
  nagpurBench: string;
  pune: string;
  nagpur: string;
  family: string;
  goa: string;
  inactive: string;
};

beforeEach(async () => {
  await resetState();
  token = (await signUpWithGoogle(app, { role: 'advocate' })).accessToken;
  const sc = await court({
    name: 'Supreme Court of India',
    kind: 'supreme_court',
    state: 'Delhi',
    website: 'https://www.sci.gov.in/',
  });
  const bhc = await court({
    name: 'Bombay High Court',
    kind: 'high_court',
    state: 'Maharashtra',
    city: 'Mumbai',
    website: 'https://bombayhighcourt.gov.in/bhc/',
    causeList: 'https://bombayhighcourt.gov.in/bhc/causelist',
    rule: 'second_fourth_closed', // the High Court's own Saturdays
    subRule: 'first_third_closed', // test value: Saturdays of the courts under it
  });
  const nagpurBench = await court({
    name: 'Bombay High Court, Nagpur Bench',
    kind: 'high_court',
    state: 'Maharashtra',
    district: 'Nagpur',
    parent: bhc,
  });
  const pune = await court({
    name: 'District and Sessions Court, Pune',
    kind: 'district_court',
    state: 'Maharashtra',
    district: 'Pune',
    city: 'Pune',
    parent: bhc,
    website: 'https://pune.dcourts.gov.in/',
    lat: 18.528,
    lng: 73.8507,
  });
  const nagpur = await court({
    name: 'District and Sessions Court, Nagpur',
    kind: 'district_court',
    state: 'Maharashtra',
    district: 'Nagpur',
    parent: nagpurBench,
  });
  const family = await court({
    name: 'Family Court, Pune',
    kind: 'family_court',
    state: 'Maharashtra',
    district: 'Pune',
    parent: bhc,
  });
  const goa = await court({
    name: 'District and Sessions Court, North Goa',
    kind: 'district_court',
    state: 'Goa',
    district: 'North Goa',
    city: 'Panaji',
  });
  const inactive = await court({
    name: 'Old Court, Pune',
    kind: 'district_court',
    state: 'Maharashtra',
    district: 'Pune',
    active: false,
  });
  ids = { sc, bhc, nagpurBench, pune, nagpur, family, goa, inactive };
});

const get = (path: string, t = token) => request(app).get(path).set(bearer(t));
const names = (res: request.Response) => res.body.items.map((i: { name: string }) => i.name);

describe('GET /v1/courts', () => {
  it('401 without a token', async () => {
    expect((await request(app).get('/v1/courts')).status).toBe(401);
  });

  it('both roles can read; inactive courts are hidden; A→Z; cache headers', async () => {
    const res = await get('/v1/courts');
    expect(res.status).toBe(200);
    expect(names(res)).not.toContain('Old Court, Pune');
    expect(names(res)).toEqual([...names(res)].sort());
    expect(res.headers['cache-control']).toBe('private, max-age=300');
    expect(res.headers.etag).toBeTruthy();

    const replay = await get('/v1/courts').set('If-None-Match', res.headers.etag as string);
    expect(replay.status).toBe(304);

    const client = await request(app)
      .post('/v1/auth/signup')
      .send({
        fullName: 'Client One',
        email: 'client1@example.com',
        phone: '9822041101',
        password: 'correct horse battery',
        role: 'client',
        device: { deviceId: `d-${randomUUID()}`, platform: 'android', model: 'P', appVersion: '1' },
      });
    expect((await get('/v1/courts', client.body.accessToken)).status).toBe(200);
  });

  it('item: city and highCourt (parent High Court) fields', async () => {
    const res = await get('/v1/courts?q=Nagpur');
    const dc = res.body.items.find((i: { id: string }) => i.id === ids.nagpur);
    expect(dc).toEqual({
      id: ids.nagpur,
      name: 'District and Sessions Court, Nagpur',
      kind: 'district_court',
      district: 'Nagpur',
      state: 'Maharashtra',
      city: null,
      taluka: null,
      highCourt: { id: ids.nagpurBench, name: 'Bombay High Court, Nagpur Bench' },
      hasLiveStream: false,
      liveStreams: { live_stream: [], vc_link: [], display_board: [] },
      hasJudgeData: false,
    });
    const sc = (await get('/v1/courts?kind=supreme_court')).body.items[0];
    expect(sc.highCourt).toBeNull();
  });

  it('q: every word must match, in any order; 1 character → 400', async () => {
    expect(names(await get('/v1/courts?q=pune%20family'))).toEqual(['Family Court, Pune']);
    expect(names(await get('/v1/courts?q=family%20nagpur'))).toEqual([]);
    expect((await get('/v1/courts?q=p')).status).toBe(400);
  });

  it('q matches name, city, district or state, any case, partial', async () => {
    expect(names(await get('/v1/courts?q=panaji'))).toEqual([
      'District and Sessions Court, North Goa',
    ]);
    expect(names(await get('/v1/courts?q=GOA'))).toEqual([
      'District and Sessions Court, North Goa',
    ]);
    expect(names(await get('/v1/courts?q=family'))).toEqual(['Family Court, Pune']);
  });

  it('state, district, kind (repeat or CSV), highCourtId filters', async () => {
    expect(names(await get('/v1/courts?state=goa'))).toEqual([
      'District and Sessions Court, North Goa',
    ]);
    expect(names(await get('/v1/courts?district=PUNE'))).toEqual([
      'District and Sessions Court, Pune',
      'Family Court, Pune',
    ]);
    expect(names(await get('/v1/courts?kind=family_court'))).toEqual(['Family Court, Pune']);
    expect(names(await get('/v1/courts?kind=supreme_court,family_court'))).toEqual([
      'Family Court, Pune',
      'Supreme Court of India',
    ]);
    expect(names(await get('/v1/courts?kind=supreme_court&kind=family_court'))).toHaveLength(2);
    expect(names(await get(`/v1/courts?highCourtId=${ids.bhc}`))).toEqual([
      'Bombay High Court',
      'Bombay High Court, Nagpur Bench',
      'District and Sessions Court, Pune',
      'Family Court, Pune',
    ]);
  });

  it('cursor works together with a filter', async () => {
    const first = await get('/v1/courts?state=Maharashtra&limit=2');
    expect(first.body.items).toHaveLength(2);
    const second = await get(
      `/v1/courts?state=Maharashtra&limit=2&cursor=${first.body.nextCursor}`,
    );
    const third = await get(
      `/v1/courts?state=Maharashtra&limit=2&cursor=${second.body.nextCursor}`,
    );
    const all = [...names(first), ...names(second), ...names(third)];
    expect(all).toHaveLength(5);
    expect(new Set(all).size).toBe(5);
    expect(third.body.nextCursor).toBeNull();
  });

  it('400 for a bad kind, highCourtId, cursor or unknown param', async () => {
    for (const q of ['kind=bogus', 'highCourtId=x', 'cursor=@@', 'foo=1']) {
      const res = await get(`/v1/courts?${q}`);
      expect(res.status, q).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('GET /v1/courts/:id', () => {
  it('district court: own links, High Court links from the parent, Supreme Court links', async () => {
    const res = await get(`/v1/courts/${ids.pune}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=300');
    expect(res.body).toMatchObject({
      id: ids.pune,
      city: 'Pune',
      highCourt: { id: ids.bhc, name: 'Bombay High Court' },
      location: { lat: 18.528, lng: 73.8507 },
      links: {
        court: {
          website: 'https://pune.dcourts.gov.in/',
          ecourts: null,
          causeList: null,
          displayBoard: null,
        },
        highCourt: {
          id: ids.bhc,
          name: 'Bombay High Court',
          website: 'https://bombayhighcourt.gov.in/bhc/',
          causeList: 'https://bombayhighcourt.gov.in/bhc/causelist',
        },
        supremeCourt: {
          id: ids.sc,
          name: 'Supreme Court of India',
          website: 'https://www.sci.gov.in/',
        },
      },
      linksVerifiedAt: null,
    });
  });

  it('district court under a bench: highCourt link = the bench (nearest High Court)', async () => {
    const res = await get(`/v1/courts/${ids.nagpur}`);
    expect(res.body.links.highCourt).toMatchObject({ id: ids.nagpurBench, website: null });
    expect(res.body.location).toBeNull();
  });

  it('null link groups: no parent High Court; the Supreme Court itself has no supremeCourt group', async () => {
    expect((await get(`/v1/courts/${ids.goa}`)).body.links.highCourt).toBeNull();
    const sc = await get(`/v1/courts/${ids.sc}`);
    expect(sc.body.links).toMatchObject({ highCourt: null, supremeCourt: null });
  });

  it('404 for unknown or inactive; 400 for a bad id', async () => {
    expect((await get(`/v1/courts/${randomUUID()}`)).status).toBe(404);
    expect((await get(`/v1/courts/${ids.inactive}`)).status).toBe(404);
    expect((await get('/v1/courts/abc')).status).toBe(400);
  });
});

describe('holidays', () => {
  beforeEach(async () => {
    await holiday({ date: '2027-01-26', name: 'Republic Day' }); // national, all
    await holiday({ date: '2027-05-01', name: 'Maharashtra Day', state: 'Maharashtra' });
    await holiday({
      date: '2027-05-10',
      endDate: '2027-06-06',
      name: 'HC Summer Vacation',
      kind: 'vacation',
      state: 'Maharashtra',
      appliesTo: 'high_court',
      filingOpen: true,
    });
    await holiday({
      date: '2027-05-03',
      name: 'District courts only',
      state: 'Maharashtra',
      appliesTo: 'subordinate',
    });
    await holiday({ date: '2027-09-17', name: 'Nagpur bench only', courtId: ids.nagpurBench });
    await holiday({ date: '2027-12-19', name: 'Goa Liberation Day', state: 'Goa' });
    await holiday({ date: '2026-12-25', name: 'Christmas 2026' });
  });

  const hnames = (res: request.Response) => res.body.items.map((i: { name: string }) => i.name);

  it('court holidays: national + state (its tier) + its own rows, sorted, year filter, item shape', async () => {
    const bench = await get(`/v1/courts/${ids.nagpurBench}/holidays?year=2027`);
    expect(bench.status).toBe(200);
    expect(bench.headers['cache-control']).toBe('private, max-age=3600');
    expect(hnames(bench)).toEqual([
      'Republic Day',
      'Maharashtra Day',
      'HC Summer Vacation',
      'Nagpur bench only',
    ]);
    expect(bench.body.nextCursor).toBeNull();
    expect(bench.body.items[2]).toEqual({
      id: expect.any(String),
      date: '2027-05-10',
      endDate: '2027-06-06',
      name: 'HC Summer Vacation',
      kind: 'vacation',
      scope: 'state',
      state: 'Maharashtra',
      courtId: null,
      appliesTo: 'high_court',
      filingOpen: true,
      sourceUrl: null,
    });

    const district = await get(`/v1/courts/${ids.pune}/holidays?year=2027`);
    expect(hnames(district)).toEqual(['Republic Day', 'Maharashtra Day', 'District courts only']);

    const sc = await get(`/v1/courts/${ids.sc}/holidays?year=2027`);
    expect(hnames(sc)).toEqual(['Republic Day']);

    expect(hnames(await get(`/v1/courts/${ids.pune}/holidays?year=2026`))).toEqual([
      'Christmas 2026',
    ]);
  });

  it('court holidays: 404 unknown/inactive court; 400 bad year', async () => {
    expect((await get(`/v1/courts/${randomUUID()}/holidays`)).status).toBe(404);
    expect((await get(`/v1/courts/${ids.inactive}/holidays`)).status).toBe(404);
    expect((await get(`/v1/courts/${ids.pune}/holidays?year=1999`)).status).toBe(400);
  });

  it('GET /v1/holidays: national only / + state / for a court; overlapping vacation ranges', async () => {
    expect(hnames(await get('/v1/holidays?from=2027-01-01&to=2027-12-31'))).toEqual([
      'Republic Day',
    ]);
    expect(
      hnames(await get('/v1/holidays?from=2027-01-01&to=2027-12-31&state=maharashtra')),
    ).toEqual(['Republic Day', 'Maharashtra Day', 'District courts only', 'HC Summer Vacation']);
    // A range starting inside the vacation still returns it.
    expect(
      hnames(await get(`/v1/holidays?from=2027-06-01&to=2027-06-30&courtId=${ids.bhc}`)),
    ).toEqual(['HC Summer Vacation']);
    expect(
      (await get(`/v1/holidays?from=2027-01-01&to=2027-01-31&courtId=${randomUUID()}`)).status,
    ).toBe(404);
  });

  it('GET /v1/holidays: 400 for bad dates, reversed or > 366-day range; 401 without token', async () => {
    for (const q of [
      'from=2027-01-01',
      'from=2027-02-30&to=2027-03-01',
      'from=2027-03-01&to=2027-02-01',
      'from=2027-01-01&to=2028-01-02',
    ]) {
      expect((await get(`/v1/holidays?${q}`)).status, q).toBe(400);
    }
    expect((await request(app).get('/v1/holidays?from=2027-01-01&to=2027-01-02')).status).toBe(401);
  });
});

describe('working-day helpers (DB)', () => {
  beforeEach(async () => {
    await holiday({ date: '2027-05-07', name: 'Friday holiday', state: 'Maharashtra' });
    await holiday({
      date: '2027-05-10',
      endDate: '2027-05-12',
      name: 'Vacation',
      kind: 'vacation',
      state: 'Maharashtra',
      appliesTo: 'high_court',
    });
  });

  it('High Court + bench use the HC own Saturday rule', async () => {
    // 8 May 2027 = 2nd Saturday → closed under Bombay HC's own rule (bench inherits it).
    expect((await courtDayStatus(ids.bhc, '2027-05-08')).closed).toBe(true);
    expect((await courtDayStatus(ids.nagpurBench, '2027-05-08')).closed).toBe(true);
    expect((await courtDayStatus(ids.bhc, '2027-05-15')).closed).toBe(false);
  });

  it('district courts use the HC subordinate rule, not the HC own rule', async () => {
    // 8 May 2027 = 2nd Saturday: HC closed, but subordinate rule first_third_closed → open.
    expect((await courtDayStatus(ids.pune, '2027-05-08')).closed).toBe(false);
    expect((await courtDayStatus(ids.nagpur, '2027-05-08')).closed).toBe(false); // via the bench
    // 1st and 3rd Saturdays → closed.
    expect((await courtDayStatus(ids.pune, '2027-05-01')).closed).toBe(true);
    expect((await courtDayStatus(ids.pune, '2027-05-15')).closed).toBe(true);
  });

  it('HC subordinate rule unknown → district Saturday closed: null, even if HC own rule is known', async () => {
    await db
      .updateTable('courts')
      .set({ subordinate_saturday_rule: 'unknown' })
      .where('id', '=', ids.bhc)
      .execute();
    expect(await courtDayStatus(ids.pune, '2027-05-08')).toEqual({
      date: '2027-05-08',
      closed: null,
      reasons: [{ type: 'saturday_rule_unknown' }],
    });
    expect((await courtDayStatus(ids.bhc, '2027-05-08')).closed).toBe(true);
  });

  it('no High Court with a known rule → Saturday closed: null (unknown)', async () => {
    expect(await courtDayStatus(ids.goa, '2027-05-08')).toEqual({
      date: '2027-05-08',
      closed: null,
      reasons: [{ type: 'saturday_rule_unknown' }],
    });
  });

  it('next working day: holiday + Saturday + Sunday chain; vacation days reported as uncertain', async () => {
    // Pune: 8 May (2nd Saturday) is open under the subordinate rule.
    expect(await courtNextWorkingDay(ids.pune, '2027-05-07')).toEqual({
      date: '2027-05-08',
      uncertain: [],
    });
    // Pune from 15 May (3rd Saturday, closed), 16 Sunday → 17 May.
    expect(await courtNextWorkingDay(ids.pune, '2027-05-15')).toEqual({
      date: '2027-05-17',
      uncertain: [],
    });
    const hc = await courtNextWorkingDay(ids.bhc, '2027-05-07');
    expect(hc.date).toBe('2027-05-13');
    expect(hc.uncertain.map((d) => d.date)).toEqual(['2027-05-10', '2027-05-11', '2027-05-12']);
    expect(hc.uncertain[0]?.reasons).toEqual([
      { type: 'vacation', name: 'Vacation', filingOpen: null },
    ]);
  });

  it('inactive or unknown court → 404', async () => {
    await expect(courtDayStatus(ids.inactive, '2027-05-04')).rejects.toMatchObject({ status: 404 });
  });
});

import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';

const app = createApp();
let token: string;

beforeEach(async () => {
  await resetState();
  token = (await signedInAdmin(app, ['moderator'])).accessToken;
});

const auth = (t = token) => ({ Authorization: `Bearer ${t}` });
const audits = (action: string) =>
  db.selectFrom('audit_logs').selectAll().where('action', '=', action).execute();
const fieldPaths = (res: request.Response) =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

async function createCourt(body: Record<string, unknown>, t = token) {
  return request(app).post('/v1/admin/courts').set(auth(t)).send(body);
}

const csvPost = (path: string, csv: string, apply = false, t = token) =>
  request(app)
    .post(`${path}${apply ? '?apply=true' : ''}`)
    .set(auth(t))
    .set('Content-Type', 'text/csv')
    .send(csv);

describe('roles', () => {
  it('moderator and super allowed; verifier → 403; app token → 401; no token → 401', async () => {
    const sup = (await signedInAdmin(app, ['super'], 'Super')).accessToken;
    const verifier = (await signedInAdmin(app, ['verifier'], 'Verifier')).accessToken;
    const appUser = (await signUpWithGoogle(app, { role: 'advocate' })).accessToken;
    expect((await request(app).get('/v1/admin/courts').set(auth())).status).toBe(200);
    expect((await request(app).get('/v1/admin/courts').set(auth(sup))).status).toBe(200);
    expect((await request(app).get('/v1/admin/courts').set(auth(verifier))).status).toBe(403);
    expect((await request(app).get('/v1/admin/courts').set(bearer(appUser))).status).toBe(401);
    expect((await request(app).get('/v1/admin/courts')).status).toBe(401);
    expect(
      (await csvPost('/v1/admin/courts/import', 'name,kind,state\nX,other,Goa', false, verifier))
        .status,
    ).toBe(403);
  });
});

describe('courts CRUD', () => {
  it('create → 201 with every field, audited; duplicate → 409; idempotent replay', async () => {
    const key = randomUUID();
    const body = {
      name: 'Bombay High Court',
      kind: 'high_court',
      state: 'Maharashtra',
      city: 'Mumbai',
      websiteUrl: 'https://bombayhighcourt.gov.in/bhc/',
      saturdayRule: 'second_fourth_closed',
      subordinateSaturdayRule: 'all_working',
      location: { lat: 18.931, lng: 72.8306 },
    };
    const res = await request(app)
      .post('/v1/admin/courts')
      .set(auth())
      .set('Idempotency-Key', key)
      .send(body);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      ...body,
      isActive: true,
      parentCourtId: null,
      ecourtsUrl: null,
      linksVerifiedAt: null,
    });
    expect(await audits('court.create')).toHaveLength(1);

    const replay = await request(app)
      .post('/v1/admin/courts')
      .set(auth())
      .set('Idempotency-Key', key)
      .send(body);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(await db.selectFrom('courts').select('id').execute()).toHaveLength(1);

    const dup = await createCourt(body);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('COURT_EXISTS');
  });

  it('400: missing name, http (not https) link, bad PIN, unknown parent', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: 'other', state: 'Goa' }, 'name'],
      [{ name: 'X', kind: 'other', state: 'Goa', websiteUrl: 'http://x.gov.in/' }, 'websiteUrl'],
      [{ name: 'X', kind: 'other', state: 'Goa', pincode: '12' }, 'pincode'],
      [{ name: 'X', kind: 'other', state: 'Goa', parentCourtId: randomUUID() }, 'parentCourtId'],
    ];
    for (const [body, path] of cases) {
      const res = await createCourt(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(fieldPaths(res)).toContain(path);
    }
  });

  it('patch: fields, deactivate (hidden from the app), loop → 400, audited with before/after', async () => {
    const hc = (await createCourt({ name: 'HC', kind: 'high_court', state: 'Goa' })).body.id;
    const dc = (
      await createCourt({ name: 'DC', kind: 'district_court', state: 'Goa', parentCourtId: hc })
    ).body.id;

    const res = await request(app)
      .patch(`/v1/admin/courts/${dc}`)
      .set(auth())
      .send({ city: 'Panaji', isActive: false, phone: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ city: 'Panaji', isActive: false, parentCourtId: hc });
    const [row] = await audits('court.update');
    expect(row?.meta).toMatchObject({
      before: { city: null, isActive: true },
      after: { city: 'Panaji', isActive: false },
    });

    const appToken = (await signUpWithGoogle(app, { role: 'advocate' })).accessToken;
    expect((await request(app).get(`/v1/courts/${dc}`).set(bearer(appToken))).status).toBe(404);
    // Admin still sees it.
    expect((await request(app).get(`/v1/admin/courts/${dc}`).set(auth())).body.isActive).toBe(
      false,
    );
    const inactive = await request(app).get('/v1/admin/courts?active=false').set(auth());
    expect(inactive.body.items.map((i: { id: string }) => i.id)).toEqual([dc]);

    const loop = await request(app)
      .patch(`/v1/admin/courts/${hc}`)
      .set(auth())
      .send({ parentCourtId: dc });
    expect(loop.status).toBe(400);
    expect(fieldPaths(loop)).toContain('parentCourtId');
    const self = await request(app)
      .patch(`/v1/admin/courts/${hc}`)
      .set(auth())
      .send({ parentCourtId: hc });
    expect(self.status).toBe(400);

    expect(
      (await request(app).patch(`/v1/admin/courts/${randomUUID()}`).set(auth()).send({ city: 'x' }))
        .status,
    ).toBe(404);
  });

  it('deactivating a court keeps rows that point to it (advocate profile)', async () => {
    const dc = (await createCourt({ name: 'DC', kind: 'district_court', state: 'Goa' })).body.id;
    const adv = await signUpWithGoogle(app, { role: 'advocate' });
    await request(app)
      .patch('/v1/advocates/me')
      .set(bearer(adv.accessToken))
      .send({ primaryCourtId: dc });
    await request(app).patch(`/v1/admin/courts/${dc}`).set(auth()).send({ isActive: false });
    const profile = await request(app).get('/v1/advocates/me').set(bearer(adv.accessToken));
    expect(profile.body.primaryCourt).toMatchObject({ id: dc, name: 'DC' });
    // …but it can't be picked again.
    const again = await request(app)
      .patch('/v1/advocates/me')
      .set(bearer(adv.accessToken))
      .send({ primaryCourtId: dc });
    expect(again.status).toBe(400);
  });
});

describe('holidays CRUD', () => {
  it('create (national / state / court) → 201 audited; scope rules → 400; duplicate → 409; delete → 204', async () => {
    const court = (await createCourt({ name: 'HC', kind: 'high_court', state: 'Goa' })).body.id;
    const national = await request(app)
      .post('/v1/admin/court-holidays')
      .set(auth())
      .send({ date: '2027-01-26', name: 'Republic Day', scope: 'national' });
    expect(national.status).toBe(201);
    expect(national.body).toMatchObject({
      scope: 'national',
      kind: 'holiday',
      appliesTo: 'all',
      filingOpen: null,
    });

    const vac = await request(app).post('/v1/admin/court-holidays').set(auth()).send({
      date: '2027-05-10',
      endDate: '2027-06-06',
      name: 'Summer',
      kind: 'vacation',
      scope: 'state',
      state: 'Goa',
      appliesTo: 'high_court',
      filingOpen: true,
    });
    expect(vac.status).toBe(201);
    expect(vac.body).toMatchObject({ endDate: '2027-06-06', filingOpen: true, scope: 'state' });

    const own = await request(app)
      .post('/v1/admin/court-holidays')
      .set(auth())
      .send({ date: '2027-12-03', name: 'Feast', scope: 'court', courtId: court });
    expect(own.body).toMatchObject({ scope: 'court', courtId: court });
    expect(await audits('court_holiday.create')).toHaveLength(3);

    const bad: [Record<string, unknown>, string][] = [
      [{ date: '2027-01-01', name: 'x', scope: 'state' }, 'state'],
      [{ date: '2027-01-01', name: 'x', scope: 'national', state: 'Goa' }, 'scope'],
      [{ date: '2027-01-01', name: 'x', scope: 'court' }, 'courtId'],
      [
        { date: '2027-01-01', name: 'x', scope: 'court', courtId: court, appliesTo: 'high_court' },
        'appliesTo',
      ],
      [{ date: '2027-01-01', name: 'x', scope: 'national', filingOpen: true }, 'filingOpen'],
      [{ date: '2027-01-05', endDate: '2027-01-01', name: 'x', scope: 'national' }, 'endDate'],
      [{ date: '2027-02-30', name: 'x', scope: 'national' }, 'date'],
      [{ date: '2027-01-01', name: 'x', scope: 'court', courtId: randomUUID() }, 'courtId'],
    ];
    for (const [body, path] of bad) {
      const res = await request(app).post('/v1/admin/court-holidays').set(auth()).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(fieldPaths(res), JSON.stringify(body)).toContain(path);
    }

    const dup = await request(app)
      .post('/v1/admin/court-holidays')
      .set(auth())
      .send({ date: '2027-01-26', name: 'Again', scope: 'national' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('HOLIDAY_EXISTS');

    const list = await request(app)
      .get('/v1/admin/court-holidays?from=2027-01-01&to=2027-12-31')
      .set(auth());
    expect(list.body.items).toHaveLength(3);

    expect(
      (await request(app).delete(`/v1/admin/court-holidays/${national.body.id}`).set(auth()))
        .status,
    ).toBe(204);
    expect((await audits('court_holiday.delete'))[0]?.meta).toMatchObject({
      before: { name: 'Republic Day' },
    });
    expect(
      (await request(app).delete(`/v1/admin/court-holidays/${national.body.id}`).set(auth()))
        .status,
    ).toBe(404);
  });
});

const COURTS_CSV = [
  'name,kind,state,district,city,parent_name,parent_state,website_url,saturday_rule,subordinate_saturday_rule,lat,lng,source_url,links_verified_on',
  'Bombay High Court,high_court,Maharashtra,Mumbai City,Mumbai,,,https://bombayhighcourt.gov.in/bhc/,second_fourth_closed,first_third_closed,,,https://bombayhighcourt.gov.in/bhc/,2026-12-14',
  '"District and Sessions Court, Pune",district_court,Maharashtra,Pune,Pune,Bombay High Court,,https://pune.dcourts.gov.in/,,,18.528,73.8507,https://pune.dcourts.gov.in/,2026-12-14',
  'High Court of Bombay at Goa,high_court,Goa,North Goa,Porvorim,Bombay High Court,Maharashtra,https://example.com/,,,,,,',
].join('\r\n');

describe('courts CSV import', () => {
  it('preview: actions + warnings, nothing saved; apply: writes, sets parents, audited', async () => {
    const preview = await csvPost('/v1/admin/courts/import', COURTS_CSV);
    expect(preview.status).toBe(200);
    expect(preview.body.applied).toBe(false);
    expect(preview.body.summary).toEqual({
      rows: 3,
      create: 3,
      update: 0,
      unchanged: 0,
      errors: 0,
    });
    expect(preview.body.rows[2].warnings[0]).toMatch(/website_url is not on a \.gov\.in/);
    expect(await db.selectFrom('courts').select('id').execute()).toHaveLength(0);

    const applied = await csvPost('/v1/admin/courts/import', COURTS_CSV, true);
    expect(applied.status).toBe(200);
    expect(applied.body.applied).toBe(true);
    const rows = await db
      .selectFrom('courts')
      .select([
        'id',
        'name',
        'parent_court_id',
        'saturday_rule',
        'subordinate_saturday_rule',
        'links_verified_at',
      ])
      .execute();
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    const bhc = byName['Bombay High Court'];
    expect(byName['District and Sessions Court, Pune']?.parent_court_id).toBe(bhc?.id);
    expect(byName['High Court of Bombay at Goa']?.parent_court_id).toBe(bhc?.id);
    expect(bhc?.saturday_rule).toBe('second_fourth_closed');
    expect(bhc?.subordinate_saturday_rule).toBe('first_third_closed');
    expect(byName['District and Sessions Court, Pune']?.subordinate_saturday_rule).toBe('unknown');
    expect(bhc?.links_verified_at).not.toBeNull();
    expect((await audits('court.import'))[0]?.meta).toMatchObject({ rows: 3 });

    // Same file again → all unchanged.
    const again = await csvPost('/v1/admin/courts/import', COURTS_CSV);
    expect(again.body.summary).toMatchObject({ create: 0, update: 0, unchanged: 3 });
  });

  it('matches by (name, state) and by ecourts_code; blank = unchanged, NULL = clear', async () => {
    const id = (
      await createCourt({
        name: 'DC Pune',
        kind: 'district_court',
        state: 'Maharashtra',
        city: 'Pune',
        phone: '020',
      })
    ).body.id;
    const upd = await csvPost(
      '/v1/admin/courts/import',
      'name,kind,state,city,phone,ecourts_code\nDC Pune,,Maharashtra,,NULL,MHPU01',
      true,
    );
    expect(upd.body.rows[0]).toMatchObject({
      action: 'update',
      changes: ['phone', 'ecourts_code'],
    });
    let row = await db
      .selectFrom('courts')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ city: 'Pune', phone: null, ecourts_code: 'MHPU01' });

    // Rename through the code.
    await csvPost(
      '/v1/admin/courts/import',
      'name,kind,state,ecourts_code\nDistrict Court Pune,,Maharashtra,MHPU01',
      true,
    );
    row = await db.selectFrom('courts').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    expect(row.name).toBe('District Court Pune');
  });

  it('row errors: preview lists them; apply → 400 with rows.<n>.<column>, nothing saved', async () => {
    const csv = [
      'name,kind,state,website_url,pincode,parent_name,saturday_rule,lat,lng',
      'A,bogus,Goa,,,,,,',
      'B,other,Goa,http://insecure.gov.in/,12,,,,',
      'C,other,Goa,,,Missing Parent,,,',
      'D,other,Goa,,,,sometimes,,',
      'E,other,Goa,,,,,18,',
      'A,other,Goa,,,,,,',
      ',other,Goa,,,,,,',
    ].join('\n');
    const preview = await csvPost('/v1/admin/courts/import', csv);
    expect(preview.status).toBe(200);
    expect(preview.body.summary.errors).toBe(7);
    const fields = preview.body.rows.map((r: { errors: { field: string }[] }) =>
      r.errors.map((e) => e.field),
    );
    expect(fields[0]).toContain('kind');
    expect(fields[1]).toEqual(expect.arrayContaining(['website_url', 'pincode']));
    expect(fields[2]).toContain('parent_name');
    expect(fields[3]).toContain('saturday_rule');
    expect(fields[4]).toContain('lat');
    expect(fields[5]).toContain('name'); // duplicate of row 1
    expect(fields[6]).toContain('name');

    const apply = await csvPost('/v1/admin/courts/import', csv, true);
    expect(apply.status).toBe(400);
    expect(fieldPaths(apply)).toEqual(
      expect.arrayContaining(['rows.1.kind', 'rows.2.website_url', 'rows.3.parent_name']),
    );
    expect(await db.selectFrom('courts').select('id').execute()).toHaveLength(0);
  });

  it('bad file: unknown/missing column, wrong cell count, empty, not text/csv → 400 path body', async () => {
    for (const csv of [
      'name,kind,state,colour\nA,other,Goa,red',
      'name,kind\nA,other',
      'name,kind,state\nA,other',
      'name,kind,state\n',
      '"open',
    ]) {
      const res = await csvPost('/v1/admin/courts/import', csv);
      expect(res.status, csv).toBe(400);
      expect(fieldPaths(res)).toEqual(['body']);
    }
    const json = await request(app).post('/v1/admin/courts/import').set(auth()).send({ csv: 'x' });
    expect(json.status).toBe(400);
  });

  it('preview and apply with the same Idempotency-Key are different requests', async () => {
    const key = randomUUID();
    const csv = 'name,kind,state\nNew Court,other,Goa';
    const p = await request(app)
      .post('/v1/admin/courts/import')
      .set(auth())
      .set('Idempotency-Key', key)
      .set('Content-Type', 'text/csv')
      .send(csv);
    expect(p.body.applied).toBe(false);
    const a = await request(app)
      .post('/v1/admin/courts/import?apply=true')
      .set(auth())
      .set('Idempotency-Key', key)
      .set('Content-Type', 'text/csv')
      .send(csv);
    expect(a.status).toBe(422);
    expect(a.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('holidays CSV import', () => {
  beforeEach(async () => {
    await createCourt({ name: 'High Court of Bombay at Goa', kind: 'high_court', state: 'Goa' });
  });

  const CSV = [
    'date,end_date,name,kind,scope,state,court_name,court_state,applies_to,filing_open,source_url',
    '2027-01-26,,Republic Day,holiday,state,Goa,,,high_court,,https://bombayhighcourt.gov.in/bhc/',
    '2027-05-10,2027-06-06,Summer Vacation,vacation,state,Goa,,,high_court,,',
    '2027-12-03,,Feast of St. Francis Xavier,,court,,High Court of Bombay at Goa,Goa,all,,',
  ].join('\n');

  it('preview → apply → re-import unchanged → update a name', async () => {
    const preview = await csvPost('/v1/admin/court-holidays/import', CSV);
    expect(preview.body.summary).toEqual({
      rows: 3,
      create: 3,
      update: 0,
      unchanged: 0,
      errors: 0,
    });
    expect(await db.selectFrom('court_holidays').select('id').execute()).toHaveLength(0);

    expect((await csvPost('/v1/admin/court-holidays/import', CSV, true)).status).toBe(200);
    const rows = await db.selectFrom('court_holidays').selectAll().orderBy('date').execute();
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({ kind: 'vacation', end_date: '2027-06-06', filing_open: null });
    expect(rows[2]?.court_id).toBeTruthy();
    expect(await audits('court_holiday.import')).toHaveLength(1);

    expect((await csvPost('/v1/admin/court-holidays/import', CSV)).body.summary.unchanged).toBe(3);

    const renamed = CSV.replace('Republic Day', 'Republic Day (renamed)');
    const upd = await csvPost('/v1/admin/court-holidays/import', renamed, true);
    expect(upd.body.rows[0]).toMatchObject({ action: 'update', changes: ['name'] });
  });

  it('rule errors and unknown court; apply → 400', async () => {
    const csv = [
      'date,end_date,name,kind,scope,state,court_name,court_state,applies_to,filing_open',
      '2027-01-01,,X,holiday,national,,,,all,true',
      '2027-01-02,,X,holiday,state,,,,all,',
      '2027-01-03,,X,holiday,court,,Nowhere Court,Goa,all,',
      '2027-01-04,2027-01-01,X,holiday,national,,,,all,',
      '2027-13-01,,X,holiday,national,,,,all,',
    ].join('\n');
    const preview = await csvPost('/v1/admin/court-holidays/import', csv);
    const fields = preview.body.rows.map((r: { errors: { field: string }[] }) =>
      r.errors.map((e) => e.field),
    );
    expect(fields[0]).toContain('filing_open');
    expect(fields[1]).toContain('state');
    expect(fields[2]).toContain('court_name');
    expect(fields[3]).toContain('end_date');
    expect(fields[4]).toContain('date');
    expect((await csvPost('/v1/admin/court-holidays/import', csv, true)).status).toBe(400);
  });
});

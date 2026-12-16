import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, setAdvocateStatus, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { refreshAuthState } from '../auth/auth.cache.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

/** A grid point in Pune: live points snap to the 0.01° grid, so distances here are exact. */
const ORIGIN = { lat: 18.52, lng: 73.86 };
/** ~1.11 km per 0.01° of latitude. */
const north = (deg: number) => ({ lat: ORIGIN.lat + deg, lng: ORIGIN.lng });

type Who = { token: string; id: string };
let phoneSeq = 0;

async function client(name = 'Client Person'): Promise<Who> {
  const r = await signUpWithGoogle(app, { role: 'client' });
  await db.updateTable('users').set({ full_name: name }).where('id', '=', r.user.id).execute();
  return { token: r.accessToken, id: r.user.id };
}

async function advocate(
  opts: {
    name?: string;
    status?: string;
    available?: boolean;
    live?: { lat: number; lng: number };
    chamber?: { lat: number; lng: number; area?: string; city?: string };
    practiceAreas?: string[];
    courtId?: string;
    languages?: string[];
  } = {},
): Promise<Who> {
  const r = await signUpWithGoogle(app, { role: 'advocate' });
  await db
    .updateTable('users')
    .set({
      full_name: opts.name ?? 'Adv Someone',
      phone_e164: `+9198${String(++phoneSeq).padStart(8, '0')}`,
      ...(opts.languages && { languages: opts.languages }),
    })
    .where('id', '=', r.user.id)
    .execute();
  await db
    .updateTable('advocate_profiles')
    .set({
      roll_name: opts.name ?? 'Adv Someone',
      enrolment_year: 2014,
      bar_association: 'Pune Bar Association',
      practice_areas: opts.practiceAreas ?? ['criminal'],
      primary_court_id: opts.courtId ?? null,
      available: opts.available ?? true,
      sos_responder: opts.available ?? true,
    })
    .where('user_id', '=', r.user.id)
    .execute();
  await setAdvocateStatus(r.user.id, opts.status ?? 'verified');
  const who = { token: r.accessToken, id: r.user.id };
  if (opts.chamber) {
    const res = await request(app)
      .patch('/v1/advocates/me')
      .set(bearer(who.token))
      .send({ chamberLocation: { area: 'Shivajinagar, Pune', ...opts.chamber } });
    expect(res.status).toBe(200);
  }
  if (opts.live) {
    await db
      .insertInto('advocate_locations')
      .values({
        advocate_id: who.id,
        location: sql<string>`ST_SetSRID(ST_MakePoint(${opts.live.lng}::float8, ${opts.live.lat}::float8), 4326)::geography`,
        accuracy_m: 20,
      })
      .execute();
  }
  return who;
}

/** Ages live rows (the updated_at trigger is bypassed, as in resetState). */
async function ageLive(minutes: number, advocateId?: string) {
  await db.transaction().execute(async (trx) => {
    await sql`set local session_replication_role = replica`.execute(trx);
    await trx
      .updateTable('advocate_locations')
      .set({ updated_at: sql<Date>`now() - make_interval(mins => ${minutes})` })
      .$if(advocateId !== undefined, (q) => q.where('advocate_id', '=', advocateId!))
      .execute();
  });
}

const nearby = (token: string, query: Record<string, unknown> = {}) =>
  request(app)
    .get('/v1/advocates/nearby')
    .query({ ...ORIGIN, ...query })
    .set(bearer(token));
const search = (token: string, query: Record<string, unknown> = {}) =>
  request(app).get('/v1/advocates/search').query(query).set(bearer(token));
const ids = (res: request.Response) => (res.body.items as { id: string }[]).map((i) => i.id);
const paths = (res: request.Response) =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

describe('PUT /v1/advocates/me/location', () => {
  it('stores the point and returns freshUntil (+30 min)', async () => {
    const a = await advocate();
    const res = await request(app)
      .put('/v1/advocates/me/location')
      .set(bearer(a.token))
      .send({ ...ORIGIN, accuracyM: 25 });
    expect(res.status).toBe(200);
    expect(res.body.stored).toBe(true);
    const until = Date.parse(res.body.freshUntil);
    expect(until - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(until - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    const row = await db
      .selectFrom('advocate_locations')
      .select(['accuracy_m'])
      .where('advocate_id', '=', a.id)
      .executeTakeFirst();
    expect(row?.accuracy_m).toBe(25);

    // second call upserts the same row
    await request(app).put('/v1/advocates/me/location').set(bearer(a.token)).send(north(0.01));
    const n = await db.selectFrom('advocate_locations').select('advocate_id').execute();
    expect(n).toHaveLength(1);
  });

  it('recordedAt is accepted but freshness counts from receipt', async () => {
    const a = await advocate();
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    const res = await request(app)
      .put('/v1/advocates/me/location')
      .set(bearer(a.token))
      .send({ ...ORIGIN, recordedAt: old });
    expect(res.status).toBe(200);
    expect(Date.parse(res.body.freshUntil)).toBeGreaterThan(Date.now() + 29 * 60_000);
  });

  it('sharing off → stored false, nothing saved', async () => {
    const a = await advocate();
    await request(app)
      .put('/v1/advocates/me/availability')
      .set(bearer(a.token))
      .send({ locationSharing: false });
    const res = await request(app)
      .put('/v1/advocates/me/location')
      .set(bearer(a.token))
      .send(ORIGIN);
    expect(res.body).toEqual({ stored: false, freshUntil: null });
    expect(await db.selectFrom('advocate_locations').select('advocate_id').execute()).toHaveLength(
      0,
    );
  });

  it('400 outside India / bad values, naming the fields', async () => {
    const a = await advocate();
    const res = await request(app)
      .put('/v1/advocates/me/location')
      .set(bearer(a.token))
      .send({ lat: 0, lng: 0, accuracyM: -1 });
    expect(res.status).toBe(400);
    expect(paths(res)).toEqual(expect.arrayContaining(['lat', 'lng', 'accuracyM']));
    const extra = await request(app)
      .put('/v1/advocates/me/location')
      .set(bearer(a.token))
      .send({ ...ORIGIN, foo: 1 });
    expect(extra.status).toBe(400);
  });

  it('401 / client 403 FORBIDDEN / unverified 403 ADVOCATE_NOT_VERIFIED', async () => {
    expect((await request(app).put('/v1/advocates/me/location').send(ORIGIN)).status).toBe(401);
    const c = await client();
    const r1 = await request(app)
      .put('/v1/advocates/me/location')
      .set(bearer(c.token))
      .send(ORIGIN);
    expect(r1.status).toBe(403);
    expect(r1.body.error.code).toBe('FORBIDDEN');
    const u = await advocate({ status: 'pending' });
    const r2 = await request(app)
      .put('/v1/advocates/me/location')
      .set(bearer(u.token))
      .send(ORIGIN);
    expect(r2.status).toBe(403);
    expect(r2.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
  });

  it('12/min per user → 429', async () => {
    const a = await advocate();
    let last = 0;
    for (let i = 0; i < 13; i += 1) {
      last = (await request(app).put('/v1/advocates/me/location').set(bearer(a.token)).send(ORIGIN))
        .status;
    }
    expect(last).toBe(429);
  });
});

describe('availability', () => {
  it('round-trips; available also drives sos_responder; shows on GET /me', async () => {
    const a = await advocate();
    const get = await request(app).get('/v1/advocates/me/availability').set(bearer(a.token));
    expect(get.body).toEqual({
      available: true,
      sosRadiusKm: 10,
      locationSharing: true,
      liveLocationFreshUntil: null,
    });
    const res = await request(app)
      .put('/v1/advocates/me/availability')
      .set(bearer(a.token))
      .send({ available: false, sosRadiusKm: 5 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, sosRadiusKm: 5, locationSharing: true });
    const row = await db
      .selectFrom('advocate_profiles')
      .select(['sos_responder'])
      .where('user_id', '=', a.id)
      .executeTakeFirstOrThrow();
    expect(row.sos_responder).toBe(false);
    const me = await request(app).get('/v1/advocates/me').set(bearer(a.token));
    expect(me.body).toMatchObject({ available: false, sosRadiusKm: 5, locationSharing: true });
  });

  it('liveLocationFreshUntil after a location; sharing off deletes the live row', async () => {
    const a = await advocate();
    await request(app).put('/v1/advocates/me/location').set(bearer(a.token)).send(ORIGIN);
    const get = await request(app).get('/v1/advocates/me/availability').set(bearer(a.token));
    expect(get.body.liveLocationFreshUntil).toEqual(expect.any(String));
    const off = await request(app)
      .put('/v1/advocates/me/availability')
      .set(bearer(a.token))
      .send({ locationSharing: false });
    expect(off.body).toMatchObject({ locationSharing: false, liveLocationFreshUntil: null });
    expect(await db.selectFrom('advocate_locations').select('advocate_id').execute()).toHaveLength(
      0,
    );
  });

  it('400: sosRadiusKm 0 / 11, empty body, unknown field (sosResponder dropped)', async () => {
    const a = await advocate();
    for (const body of [{ sosRadiusKm: 0 }, { sosRadiusKm: 11 }, {}, { sosResponder: true }]) {
      const res = await request(app)
        .put('/v1/advocates/me/availability')
        .set(bearer(a.token))
        .send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('client 403, unverified 403, 401', async () => {
    const c = await client();
    expect(
      (
        await request(app)
          .put('/v1/advocates/me/availability')
          .set(bearer(c.token))
          .send({ available: true })
      ).status,
    ).toBe(403);
    const u = await advocate({ status: 'not_started' });
    const r = await request(app).get('/v1/advocates/me/availability').set(bearer(u.token));
    expect(r.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    expect((await request(app).get('/v1/advocates/me/availability')).status).toBe(401);
  });
});

describe('chamber location (PATCH /v1/advocates/me)', () => {
  it('sets, shows on GET, clears with null', async () => {
    const a = await advocate({ status: 'not_started' });
    const res = await request(app)
      .patch('/v1/advocates/me')
      .set(bearer(a.token))
      .send({
        chamberLocation: { lat: 18.53, lng: 73.85, area: 'Shivajinagar, Pune', placeId: 'ChIJx' },
      });
    expect(res.status).toBe(200);
    expect(res.body.chamberLocation).toEqual({
      lat: 18.53,
      lng: 73.85,
      area: 'Shivajinagar, Pune',
      city: null,
      placeId: 'ChIJx',
    });
    const cleared = await request(app)
      .patch('/v1/advocates/me')
      .set(bearer(a.token))
      .send({ chamberLocation: null });
    expect(cleared.body.chamberLocation).toBeNull();
  });

  it('400 outside India / missing area', async () => {
    const a = await advocate();
    const res = await request(app)
      .patch('/v1/advocates/me')
      .set(bearer(a.token))
      .send({ chamberLocation: { lat: 51.5, lng: -0.1 } });
    expect(res.status).toBe(400);
    expect(paths(res)).toEqual(
      expect.arrayContaining([
        'chamberLocation.lat',
        'chamberLocation.lng',
        'chamberLocation.area',
      ]),
    );
  });
});

describe('GET /v1/advocates/nearby', () => {
  it('client sees only verified + available advocates, nearest first, rounded, no coordinates', async () => {
    const c = await client();
    const near = await advocate({ name: 'Near One', live: north(0.01) }); // 1.11 km → 1.5
    const mid = await advocate({ name: 'Mid Two', live: north(0.04) }); // 4.45 km → 4.5
    await advocate({ name: 'Far Off', live: north(0.07), available: false }); // unavailable
    await advocate({ name: 'Unverified', live: north(0.01), status: 'pending' });
    await advocate({ name: 'Out Of Range', live: north(0.2) }); // 22 km

    const res = await nearby(c.token);
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([near.id, mid.id]);
    expect(res.body.items.map((i: { distanceKm: number }) => i.distanceKm)).toEqual([1.5, 4.5]);
    expect(res.body.total).toBe(2);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.items[0]).toEqual({
      id: near.id,
      name: 'Near One',
      photoUrl: null,
      verified: true,
      yearsAtBar: expect.any(Number),
      practiceAreas: ['criminal'],
      primaryCourt: null,
      area: null,
      available: true,
      distanceKm: 1.5,
    });
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/"lat"|"lng"|phone|email|18\.53/);

    // a wider radius reaches the 22 km one
    expect(ids(await nearby(c.token, { radiusKm: 25 }))).toHaveLength(3);
  });

  it('advocates can call it too; never lists the caller', async () => {
    const me = await advocate({ live: ORIGIN });
    const other = await advocate({ live: north(0.01) });
    expect(ids(await nearby(me.token))).toEqual([other.id]);
  });

  it('live when fresh; chamber when stale or sharing off; hidden when neither', async () => {
    const c = await client();
    const stale = await advocate({ live: north(0.01), chamber: { lat: 18.52, lng: 73.88 } });
    await ageLive(31, stale.id);
    const off = await advocate({ live: north(0.01), chamber: { lat: 18.52, lng: 73.9 } });
    await db
      .updateTable('advocate_profiles')
      .set({ location_sharing: false })
      .where('user_id', '=', off.id)
      .execute();
    const nothing = await advocate();
    await ageLive(31);
    const staleOnly = await advocate({ live: north(0.01) });
    await ageLive(40, staleOnly.id);

    const res = await nearby(c.token);
    // chamber 18.52,73.88 = ~2.1 km → 2.5; 73.90 = ~4.2 km → 4.5
    expect(
      res.body.items.map((i: { id: string; distanceKm: number }) => [i.id, i.distanceKm]),
    ).toEqual([
      [stale.id, 2.5],
      [off.id, 4.5],
    ]);
    expect(ids(res)).not.toContain(nothing.id);
    expect(ids(res)).not.toContain(staleOnly.id);
  });

  it('rounding: within 0.5 km → 0.5; chamber at ~1.2 km → 1.5', async () => {
    const c = await client();
    await advocate({ live: ORIGIN });
    await advocate({ chamber: { lat: 18.5308, lng: 73.86 } });
    const res = await nearby(c.token);
    expect(res.body.items.map((i: { distanceKm: number }) => i.distanceKm)).toEqual([0.5, 1.5]);
  });

  it('hidden: suspended, deleted, deletion pending, advocate-suspended', async () => {
    const c = await client();
    const a = await advocate({ live: north(0.01) });
    const b = await advocate({ live: north(0.01) });
    const d = await advocate({ live: north(0.01) });
    const e = await advocate({ live: north(0.01) });
    const ok = await advocate({ live: north(0.01) });
    await db.updateTable('users').set({ status: 'suspended' }).where('id', '=', a.id).execute();
    await db.updateTable('users').set({ deleted_at: new Date() }).where('id', '=', b.id).execute();
    await db
      .updateTable('users')
      .set({ deletion_requested_at: new Date() })
      .where('id', '=', d.id)
      .execute();
    await setAdvocateStatus(e.id, 'suspended');
    expect(ids(await nearby(c.token))).toEqual([ok.id]);
  });

  it('blocked either way → hidden (nearby, search, profile)', async () => {
    const c = await client();
    const blockedByMe = await advocate({ name: 'Blocked Byme', live: north(0.01) });
    const blockedMe = await advocate({ name: 'Blocked Me', live: north(0.01) });
    const ok = await advocate({ name: 'Visible', live: north(0.02) });
    const r = await request(app).post(`/v1/users/${blockedByMe.id}/block`).set(bearer(c.token));
    expect(r.status).toBe(201);
    await request(app).post(`/v1/users/${c.id}/block`).set(bearer(blockedMe.token));
    expect(ids(await nearby(c.token))).toEqual([ok.id]);
    expect(ids(await search(c.token, { q: 'Blocked' }))).toEqual([]);
    for (const x of [blockedByMe, blockedMe]) {
      expect((await request(app).get(`/v1/advocates/${x.id}`).set(bearer(c.token))).status).toBe(
        404,
      );
    }
    // unblock → visible again
    await request(app).delete(`/v1/users/${blockedByMe.id}/block`).set(bearer(c.token));
    expect(ids(await nearby(c.token))).toContain(blockedByMe.id);
  });

  it('cursor pages without duplicates; total only on page 1', async () => {
    const c = await client();
    const made: string[] = [];
    for (let i = 0; i < 5; i += 1) made.push((await advocate({ live: north(0.01 * (i % 3)) })).id);
    const seen: string[] = [];
    let cursor: string | undefined;
    let first = true;
    do {
      const res = await nearby(c.token, { limit: 2, ...(cursor && { cursor }) });
      expect(res.status).toBe(200);
      if (first) expect(res.body.total).toBe(5);
      else expect(res.body.total).toBeUndefined();
      first = false;
      seen.push(...ids(res));
      cursor = res.body.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.sort()).toEqual([...made].sort());
  });

  it('practiceArea filter', async () => {
    const c = await client();
    const fam = await advocate({ live: north(0.01), practiceAreas: ['family', 'civil'] });
    await advocate({ live: north(0.01), practiceAreas: ['criminal'] });
    expect(ids(await nearby(c.token, { practiceArea: 'family' }))).toEqual([fam.id]);
  });

  it('400: missing lat, radius out of range, bad cursor; 401', async () => {
    const c = await client();
    const r1 = await request(app)
      .get('/v1/advocates/nearby')
      .query({ lng: 73.8 })
      .set(bearer(c.token));
    expect(r1.status).toBe(400);
    expect(paths(r1)).toContain('lat');
    for (const radiusKm of [0, 3, 26]) {
      expect((await nearby(c.token, { radiusKm })).status).toBe(400);
    }
    const bad = await nearby(c.token, { cursor: 'abc' });
    expect(bad.status).toBe(400);
    expect(paths(bad)).toContain('cursor');
    expect((await request(app).get('/v1/advocates/nearby').query(ORIGIN)).status).toBe(401);
  });

  it('30/min per user (shared with search) → 429', async () => {
    const c = await client();
    for (let i = 0; i < 30; i += 1) expect((await search(c.token)).status).toBe(200);
    const res = await nearby(c.token);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('GET /v1/advocates/search', () => {
  it('by name: finds unavailable advocates with available=false; never unverified', async () => {
    const c = await client();
    const off = await advocate({ name: 'Meera Kulkarni', available: false });
    const on = await advocate({ name: 'Meera Joshi' });
    await advocate({ name: 'Meera Pending', status: 'pending' });
    await advocate({ name: 'Ravi Patil' });
    const res = await search(c.token, { q: 'meera' });
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([on.id, off.id]); // A → Z: Joshi, Kulkarni
    expect(res.body.items.map((i: { available: boolean }) => i.available)).toEqual([true, false]);
    expect(res.body.items[0].distanceKm).toBeNull();
    expect(res.body.total).toBe(2);
    expect((await search(c.token, { q: 'meera', available: 'true' })).body.items).toHaveLength(1);
  });

  it('distanceKm with lat,lng; courtId filter; area from chamber else court city/district', async () => {
    const c = await client();
    const courtId = await insertCourt({ name: 'District Court, Pune', district: 'Pune' });
    const a = await advocate({ name: 'Alpha', courtId, live: north(0.01) });
    const b = await advocate({
      name: 'Beta',
      chamber: { lat: 18.53, lng: 73.86, area: 'Deccan, Pune' },
    });
    const res = await search(c.token, { ...ORIGIN });
    expect(
      res.body.items.map((i: { id: string; distanceKm: number; area: string }) => [
        i.id,
        i.distanceKm,
        i.area,
      ]),
    ).toEqual([
      [a.id, 1.5, 'Pune'],
      [b.id, 1.5, 'Deccan, Pune'],
    ]);
    expect(ids(await search(c.token, { courtId }))).toEqual([a.id]);
  });

  it('400: lat without lng, short q, bad available', async () => {
    const c = await client();
    expect(paths(await search(c.token, { lat: 18.5 }))).toContain('lng');
    expect((await search(c.token, { q: 'a' })).status).toBe(400);
    expect((await search(c.token, { available: 'yes' })).status).toBe(400);
  });

  it('wildcards are literal', async () => {
    const c = await client();
    await advocate({ name: 'Anil Rao' });
    expect((await search(c.token, { q: '%%' })).body.items).toHaveLength(0);
  });
});

describe('GET /v1/advocates/:id', () => {
  it('public fields only; distance only with lat,lng', async () => {
    const c = await client();
    const a = await advocate({ name: 'Meera Kulkarni', live: north(0.01) });
    await db
      .updateTable('advocate_profiles')
      .set({ bio: 'About me' })
      .where('user_id', '=', a.id)
      .execute();
    const res = await request(app).get(`/v1/advocates/${a.id}`).set(bearer(c.token));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: a.id,
      name: 'Meera Kulkarni',
      photoUrl: null,
      verified: true,
      yearsAtBar: expect.any(Number),
      practiceAreas: ['criminal'],
      primaryCourt: null,
      area: null,
      available: true,
      distanceKm: null,
      bio: 'About me',
      languages: [],
      barAssociation: 'Pune Bar Association',
      stats: { sosResponded: 0 },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/phone|email|\+91|gmail/);
    const withDist = await request(app)
      .get(`/v1/advocates/${a.id}`)
      .query(ORIGIN)
      .set(bearer(c.token));
    expect(withDist.body.distanceKm).toBe(1.5);
  });

  it('404: unverified, suspended, unknown, self; 400 bad id; 401', async () => {
    const c = await client();
    const u = await advocate({ status: 'pending' });
    const s = await advocate();
    await setAdvocateStatus(s.id, 'suspended');
    for (const id of [u.id, s.id, randomUUID(), c.id]) {
      expect((await request(app).get(`/v1/advocates/${id}`).set(bearer(c.token))).status).toBe(404);
    }
    const me = await advocate();
    expect((await request(app).get(`/v1/advocates/${me.id}`).set(bearer(me.token))).status).toBe(
      404,
    );
    expect((await request(app).get('/v1/advocates/abc').set(bearer(c.token))).status).toBe(400);
    expect((await request(app).get(`/v1/advocates/${s.id}`)).status).toBe(401);
  });

  it('/v1/advocates/me still goes to the own profile', async () => {
    const a = await advocate();
    const res = await request(app).get('/v1/advocates/me').set(bearer(a.token));
    expect(res.body.advocateStatus).toBe('verified');
  });
});

describe('blocks', () => {
  it('block 201, again 200, list, unblock 204, unblock again 404', async () => {
    const c = await client();
    const a = await advocate({ name: 'Target' });
    const r1 = await request(app).post(`/v1/users/${a.id}/block`).set(bearer(c.token));
    expect(r1.status).toBe(201);
    expect(r1.body).toMatchObject({ userId: a.id, name: 'Target', photoUrl: null });
    expect((await request(app).post(`/v1/users/${a.id}/block`).set(bearer(c.token))).status).toBe(
      200,
    );
    const list = await request(app).get('/v1/me/blocks').set(bearer(c.token));
    expect(list.body).toMatchObject({ items: [{ userId: a.id }], nextCursor: null });
    // the other side's list is their own
    expect((await request(app).get('/v1/me/blocks').set(bearer(a.token))).body.items).toEqual([]);
    expect((await request(app).delete(`/v1/users/${a.id}/block`).set(bearer(c.token))).status).toBe(
      204,
    );
    expect((await request(app).delete(`/v1/users/${a.id}/block`).set(bearer(c.token))).status).toBe(
      404,
    );
  });

  it('list pages newest first', async () => {
    const c = await client();
    const made: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const a = await advocate();
      made.push(a.id);
      await request(app).post(`/v1/users/${a.id}/block`).set(bearer(c.token));
    }
    const p1 = await request(app).get('/v1/me/blocks').query({ limit: 2 }).set(bearer(c.token));
    const p2 = await request(app)
      .get('/v1/me/blocks')
      .query({ limit: 2, cursor: p1.body.nextCursor })
      .set(bearer(c.token));
    const all = [...p1.body.items, ...p2.body.items].map((i: { userId: string }) => i.userId);
    expect(all).toEqual([...made].reverse());
  });

  it('self → 422, unknown → 404, bad id → 400, 401', async () => {
    const c = await client();
    const self = await request(app).post(`/v1/users/${c.id}/block`).set(bearer(c.token));
    expect(self.status).toBe(422);
    expect(self.body.error.code).toBe('CANNOT_BLOCK_SELF');
    expect(
      (await request(app).post(`/v1/users/${randomUUID()}/block`).set(bearer(c.token))).status,
    ).toBe(404);
    expect((await request(app).post('/v1/users/x/block').set(bearer(c.token))).status).toBe(400);
    expect((await request(app).post(`/v1/users/${c.id}/block`)).status).toBe(401);
    expect((await request(app).get('/v1/me/blocks')).status).toBe(401);
  });
});

describe('locations.cleanup job', () => {
  it('deletes only live rows older than 24 h', async () => {
    const a = await advocate({ live: ORIGIN });
    const b = await advocate({ live: ORIGIN });
    await ageLive(25 * 60, a.id);
    const job = PERIODIC_JOBS.find((j) => j.name === 'locations.cleanup')!;
    expect(job.destructive).toBe(false);
    expect(await job.run('report')).toEqual({ deleted: 1 });
    const left = await db.selectFrom('advocate_locations').select('advocate_id').execute();
    expect(left.map((r) => r.advocate_id)).toEqual([b.id]);
  });
});

describe('profile stats.sosResponded', () => {
  it('counts accepted / on_the_way / reached incidents', async () => {
    const a = await advocate();
    const c = await client();
    for (const status of ['accepted', 'reached', 'declined']) {
      const inc = await db
        .insertInto('sos_incidents')
        .values({
          raised_by: c.id,
          category: 'A',
          location: sql<string>`ST_SetSRID(ST_MakePoint(73.86, 18.52), 4326)::geography`,
          countdown_ends_at: new Date(),
          status: 'resolved',
          resolution: 'marked_safe',
          resolved_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('sos_responders')
        .values({ incident_id: inc.id, advocate_id: a.id, band_km: 2, status })
        .execute();
    }
    await refreshAuthState(a.id);
    const res = await request(app).get('/v1/advocates/me').set(bearer(a.token));
    expect(res.body.stats.sosResponded).toBe(2);
    const pub = await request(app).get(`/v1/advocates/${a.id}`).set(bearer(c.token));
    expect(pub.body.stats.sosResponded).toBe(2);
  });
});

describe('nearby: place origin, filters, area text', () => {
  it('a place point (origin=place) works exactly like GPS; bad origin → 400', async () => {
    const c = await client();
    const a = await advocate({ live: north(0.01) });
    const gps = await nearby(c.token, { origin: 'gps' });
    const place = await nearby(c.token, { origin: 'place' });
    expect(place.status).toBe(200);
    expect(place.body).toEqual(gps.body);
    expect(ids(place)).toEqual([a.id]);
    const bad = await nearby(c.token, { origin: 'map' });
    expect(bad.status).toBe(400);
    expect(paths(bad)).toContain('origin');
  });

  it('a point ~20 km away → empty at the default 10 km; found at 25 km', async () => {
    const c = await client();
    await advocate({ live: north(0.01) });
    const far = { lat: ORIGIN.lat + 0.18, lng: ORIGIN.lng }; // ~20 km north
    const res = await nearby(c.token, { ...far, origin: 'place' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ items: [], nextCursor: null, total: 0 });
    expect(ids(await nearby(c.token, { ...far, radiusKm: 25 }))).toHaveLength(1);
  });

  it('radius: only 2, 5, 10, 25; default 10', async () => {
    const c = await client();
    const at = (km: number) => advocate({ live: north(Math.round((km / 111.2) * 100) / 100) });
    const a1 = await at(1);
    const a4 = await at(4);
    const a8 = await at(8);
    const a20 = await at(20);
    expect(ids(await nearby(c.token, { radiusKm: 2 }))).toEqual([a1.id]);
    expect(ids(await nearby(c.token, { radiusKm: 5 }))).toEqual([a1.id, a4.id]);
    expect(ids(await nearby(c.token))).toEqual([a1.id, a4.id, a8.id]);
    expect(ids(await nearby(c.token, { radiusKm: 25 }))).toEqual([a1.id, a4.id, a8.id, a20.id]);
    for (const radiusKm of [1, 6, 15, 30, 'x']) {
      const r = await nearby(c.token, { radiusKm });
      expect(r.status).toBe(400);
      expect(paths(r)).toContain('radiusKm');
    }
  });

  it('filters: q, practiceArea (one or more), courtId, language, area; combined', async () => {
    const c = await client();
    const courtId = await insertCourt();
    const priya = await advocate({
      name: 'Priya Deshmukh',
      live: north(0.01),
      practiceAreas: ['family'],
      courtId,
      languages: ['Marathi', 'English'],
      chamber: { lat: 18.53, lng: 73.81, area: 'Kothrud', city: 'Pune' },
    });
    const rahul = await advocate({
      name: 'Rahul Patil',
      live: north(0.02),
      practiceAreas: ['criminal', 'civil'],
      languages: ['Hindi'],
      chamber: { lat: 18.52, lng: 73.85, area: 'Shivajinagar', city: 'Pune' },
    });
    const sunil = await advocate({
      name: 'Sunil Priyadarshi',
      live: north(0.03),
      practiceAreas: ['labour'],
      courtId,
      languages: ['english'],
    });
    expect(ids(await nearby(c.token, { q: 'priya' }))).toEqual([priya.id, sunil.id]);
    expect(ids(await nearby(c.token, { practiceArea: 'family' }))).toEqual([priya.id]);
    expect(ids(await nearby(c.token, { practiceArea: 'family,civil' }))).toEqual([
      priya.id,
      rahul.id,
    ]);
    const repeated = await request(app)
      .get('/v1/advocates/nearby?practiceArea=labour&practiceArea=criminal')
      .query(ORIGIN)
      .set(bearer(c.token));
    expect(ids(repeated)).toEqual([rahul.id, sunil.id]);
    expect(ids(await nearby(c.token, { courtId }))).toEqual([priya.id, sunil.id]);
    expect(ids(await nearby(c.token, { language: 'ENGLISH' }))).toEqual([priya.id, sunil.id]);
    expect(ids(await nearby(c.token, { area: 'kothr' }))).toEqual([priya.id]);
    expect(ids(await nearby(c.token, { area: 'pune' }))).toEqual([priya.id, rahul.id]);
    // combined
    expect(
      ids(
        await nearby(c.token, {
          q: 'priya',
          language: 'english',
          courtId,
          practiceArea: 'labour',
        }),
      ),
    ).toEqual([sunil.id]);
    expect(ids(await nearby(c.token, { q: 'rahul', practiceArea: 'family' }))).toEqual([]);
    // the same filters on search
    expect(ids(await search(c.token, { area: 'Shivaji', language: 'hindi' }))).toEqual([rahul.id]);
    expect(ids(await search(c.token, { practiceArea: 'labour,family' }))).toEqual([
      priya.id,
      sunil.id,
    ]);
    // bad values
    for (const query of [
      { practiceArea: 'cooking' },
      { courtId: 'x' },
      { language: 'a' },
      { area: 'k' },
    ]) {
      const r = await nearby(c.token, query);
      expect(r.status).toBe(400);
      const key = Object.keys(query)[0]!;
      expect(paths(r).some((p: string) => p === key || p.startsWith(`${key}.`))).toBe(true);
    }
  });

  it('area text without lat/lng: available matches only, A → Z, distance null', async () => {
    const c = await client();
    const z = await advocate({
      name: 'Zoya Kale',
      chamber: { lat: 18.5, lng: 73.8, area: 'Kothrud' },
    });
    const a = await advocate({
      name: 'Amit Joshi',
      live: north(0.01),
      chamber: { lat: 18.51, lng: 73.8, area: 'Kothrud Depot', city: 'Pune' },
    });
    await advocate({
      name: 'Off Duty',
      available: false,
      chamber: { lat: 18.5, lng: 73.8, area: 'Kothrud' },
    });
    await advocate({ name: 'Other Place', chamber: { lat: 18.5, lng: 73.9, area: 'Hadapsar' } });
    const res = await request(app)
      .get('/v1/advocates/nearby')
      .query({ area: 'KOTHRUD' })
      .set(bearer(c.token));
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([a.id, z.id]);
    expect(res.body.total).toBe(2);
    expect(res.body.items.map((i: { distanceKm: unknown }) => i.distanceKm)).toEqual([null, null]);
    expect(res.body.items[0].area).toBe('Kothrud Depot');
    expect(JSON.stringify(res.body)).not.toMatch(/"lat"|"lng"|18\.5/);
    // pages by name
    const p1 = await request(app)
      .get('/v1/advocates/nearby')
      .query({ area: 'kothrud', limit: 1 })
      .set(bearer(c.token));
    const p2 = await request(app)
      .get('/v1/advocates/nearby')
      .query({ area: 'kothrud', limit: 1, cursor: p1.body.nextCursor })
      .set(bearer(c.token));
    expect([...ids(p1), ...ids(p2)]).toEqual([a.id, z.id]);
    expect(p2.body.nextCursor).toBeNull();
    // with lat/lng too: area filters, distance sort, distance shown
    // with lat/lng too: area filters, sorted by distance, distance shown (Zoya's chamber ~6.7 km)
    const both = await nearby(c.token, { area: 'kothrud' });
    expect(ids(both)).toEqual([a.id, z.id]);
    expect(both.body.items.map((i: { distanceKm: number }) => i.distanceKm)).toEqual([1.5, 7]);
    expect(ids(await nearby(c.token, { area: 'kothrud', radiusKm: 2 }))).toEqual([a.id]);
    // no match → empty
    const none = await request(app)
      .get('/v1/advocates/nearby')
      .query({ area: 'Baner' })
      .set(bearer(c.token));
    expect(none.body).toMatchObject({ items: [], nextCursor: null, total: 0 });
  });

  it('400 with neither lat/lng nor area; chamber city is stored and returned', async () => {
    const c = await client();
    const r = await request(app).get('/v1/advocates/nearby').set(bearer(c.token));
    expect(r.status).toBe(400);
    expect(paths(r)).toContain('lat');
    const a = await advocate({ chamber: { lat: 18.5, lng: 73.8, area: 'Kothrud', city: 'Pune' } });
    const me = await request(app).get('/v1/advocates/me').set(bearer(a.token));
    expect(me.body.chamberLocation).toMatchObject({ area: 'Kothrud', city: 'Pune' });
  });
});

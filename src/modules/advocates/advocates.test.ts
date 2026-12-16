import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bearer,
  setAdvocateStatus,
  signUpWithGoogle,
  testDevice,
} from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { refreshAuthState } from '../auth/auth.cache.js';
import { yearsAtBar } from './advocates.service.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const getProfile = (token: string) => request(app).get('/v1/advocates/me').set(bearer(token));
const patchProfile = (token: string, body: unknown) =>
  request(app)
    .patch('/v1/advocates/me')
    .set(bearer(token))
    .send(body as object);

const paths = (res: request.Response) =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

async function advocate() {
  return signUpWithGoogle(app, { role: 'advocate' });
}

async function client() {
  const res = await request(app).post('/v1/auth/signup').send({
    fullName: 'Client One',
    email: 'client1@example.com',
    phone: '9822041101',
    password: 'correct horse battery',
    role: 'client',
    device: testDevice(),
  });
  if (res.status !== 201) throw new Error(`signup ${res.status}`);
  return res.body as { accessToken: string };
}

/** Puts an advocate in a verification status with roll fields filled (as after a submit). */
async function withStatus(userId: string, status: string, courtId?: string) {
  await db
    .updateTable('advocate_profiles')
    .set({
      roll_name: 'Asha Kulkarni',
      state_bar_council: 'Maharashtra & Goa',
      enrolment_no: `MAH/${Math.floor(Math.random() * 9000) + 1000}/2014`,
      enrolment_year: 2014,
      bar_association: 'Pune Bar Association',
      practice_areas: ['criminal'],
      primary_court_id: courtId ?? null,
    })
    .where('user_id', '=', userId)
    .execute();
  await setAdvocateStatus(userId, status);
  await refreshAuthState(userId);
}

describe('auth and role', () => {
  it('401 without a token (GET and PATCH)', async () => {
    expect((await request(app).get('/v1/advocates/me')).status).toBe(401);
    expect((await request(app).patch('/v1/advocates/me').send({ bio: 'x' })).status).toBe(401);
  });

  it('client → 403 for GET and PATCH', async () => {
    const { accessToken } = await client();
    const get = await getProfile(accessToken);
    expect(get.status).toBe(403);
    expect(get.body.error.code).toBe('FORBIDDEN');
    expect((await patchProfile(accessToken, { bio: 'Hi' })).status).toBe(403);
  });
});

describe('GET /v1/advocates/me', () => {
  it('new advocate (not_started): empty profile, stats 0', async () => {
    const { accessToken } = await advocate();
    const res = await getProfile(accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      bio: null,
      practiceAreas: [],
      primaryCourt: null,
      chamberAddress: null,
      languages: [],
      barAssociation: null,
      rollName: null,
      stateBarCouncil: null,
      enrolmentNo: null,
      enrolmentYear: null,
      yearsAtBar: null,
      advocateStatus: 'not_started',
      available: true,
      openToWork: false,
      chamberLocation: null,
      locationSharing: true,
      sosRadiusKm: 10,
      liveLocationFreshUntil: null,
      stats: { cases: 0, sosResponded: 0, connections: 0 },
    });
  });

  it('verified advocate: roll fields, court object, yearsAtBar', async () => {
    const { accessToken, user } = await advocate();
    const courtId = await insertCourt({ name: 'District and Sessions Court, Pune' });
    await withStatus(user.id, 'verified', courtId);
    const res = await getProfile(accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      rollName: 'Asha Kulkarni',
      stateBarCouncil: 'Maharashtra & Goa',
      enrolmentYear: 2014,
      yearsAtBar: yearsAtBar(2014),
      barAssociation: 'Pune Bar Association',
      practiceAreas: ['criminal'],
      advocateStatus: 'verified',
      primaryCourt: {
        id: courtId,
        name: 'District and Sessions Court, Pune',
        kind: 'district_court',
        district: 'Pune',
        state: 'Maharashtra',
      },
    });
  });

  it('yearsAtBar uses the IST year and is null without a year', () => {
    expect(yearsAtBar(null)).toBeNull();
    // 31 Dec 2026 19:00 UTC is already 1 Jan 2027 in India.
    expect(yearsAtBar(2014, Date.UTC(2026, 11, 31, 19, 0))).toBe(13);
    expect(yearsAtBar(2014, Date.UTC(2026, 11, 31, 18, 0))).toBe(12);
  });
});

describe('PATCH /v1/advocates/me', () => {
  it('each editable field saves; response = GET body', async () => {
    const { accessToken, user } = await advocate();
    await withStatus(user.id, 'verified');
    const courtId = await insertCourt();
    const res = await patchProfile(accessToken, {
      bio: '  About me.  ',
      chamberAddress: ' Shivajinagar, Pune ',
      practiceAreas: ['property', 'criminal', 'civil'],
      languages: ['English', 'Hindi', 'english'],
      openToWork: true,
      primaryCourtId: courtId,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      bio: 'About me.',
      chamberAddress: 'Shivajinagar, Pune',
      practiceAreas: ['property', 'criminal', 'civil'],
      languages: ['English', 'Hindi'],
      openToWork: true,
      primaryCourt: { id: courtId },
    });
    expect((await getProfile(accessToken)).body).toEqual(res.body);
    // languages is the account's list, shared with GET /v1/me
    const me = await request(app).get('/v1/me').set(bearer(accessToken));
    expect(me.body.user.languages).toEqual(['English', 'Hindi']);
    expect(me.body.user.bio).toBe('About me.');
  });

  it('partial update leaves other fields alone', async () => {
    const { accessToken } = await advocate();
    await patchProfile(accessToken, { bio: 'Bio', chamberAddress: 'Chamber' });
    const res = await patchProfile(accessToken, { openToWork: true });
    expect(res.body).toMatchObject({ bio: 'Bio', chamberAddress: 'Chamber', openToWork: true });
  });

  it('chamberAddress: cleaned like bio; null and "" clear; 200 ok, 201 → 400', async () => {
    const { accessToken } = await advocate();
    let res = await patchProfile(accessToken, {
      chamberAddress: '  Office 4,\u0007 FC Road\r\n\n\n\nPune  ',
    });
    expect(res.body.chamberAddress).toBe('Office 4, FC Road\n\nPune');
    for (const empty of ['', null]) {
      await patchProfile(accessToken, { chamberAddress: 'x' });
      res = await patchProfile(accessToken, { chamberAddress: empty });
      expect(res.body.chamberAddress).toBeNull();
    }
    expect((await patchProfile(accessToken, { chamberAddress: 'a'.repeat(200) })).status).toBe(200);
    res = await patchProfile(accessToken, { chamberAddress: 'a'.repeat(201) });
    expect(res.status).toBe(400);
    expect(paths(res)).toContain('chamberAddress');
  });

  it('bio: same rules as PATCH /v1/me (500 ok, 501 → 400, cleaning)', async () => {
    const { accessToken } = await advocate();
    expect((await patchProfile(accessToken, { bio: 'a'.repeat(500) })).status).toBe(200);
    const res = await patchProfile(accessToken, { bio: 'a'.repeat(501) });
    expect(res.status).toBe(400);
    expect(paths(res)).toContain('bio');
    const cleaned = await patchProfile(accessToken, { bio: 'A\n\n\n\nB\u0000' });
    expect(cleaned.body.bio).toBe('A\n\nB');
  });

  it('bio set on one route shows on the other', async () => {
    const { accessToken } = await advocate();
    await request(app).patch('/v1/me').set(bearer(accessToken)).send({ bio: 'From me' });
    expect((await getProfile(accessToken)).body.bio).toBe('From me');
    await patchProfile(accessToken, { bio: 'From advocates' });
    const me = await request(app).get('/v1/me').set(bearer(accessToken));
    expect(me.body.user.bio).toBe('From advocates');
  });

  it('400 for invalid values', async () => {
    const { accessToken } = await advocate();
    const cases: [unknown, string][] = [
      [{ practiceAreas: [] }, 'practiceAreas'],
      [{ practiceAreas: ['bail'] }, 'practiceAreas.0'],
      [{ practiceAreas: ['civil', 'civil'] }, 'practiceAreas'],
      [{ languages: ['English', ' '] }, 'languages.1'],
      [{ openToWork: 'yes' }, 'openToWork'],
      [{ primaryCourtId: 'not-a-uuid' }, 'primaryCourtId'],
      [{ primaryCourtId: randomUUID() }, 'primaryCourtId'],
    ];
    for (const [body, path] of cases) {
      const res = await patchProfile(accessToken, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(paths(res), JSON.stringify(body)).toContain(path);
    }
  });

  it('inactive court → 400 primaryCourtId', async () => {
    const { accessToken } = await advocate();
    const courtId = await insertCourt();
    await db.updateTable('courts').set({ is_active: false }).where('id', '=', courtId).execute();
    const res = await patchProfile(accessToken, { primaryCourtId: courtId });
    expect(res.status).toBe(400);
    expect(paths(res)).toContain('primaryCourtId');
  });

  it('roll fields, read-only and unknown fields → 400 naming each; nothing saved', async () => {
    const { accessToken, user } = await advocate();
    await withStatus(user.id, 'verified');
    const res = await patchProfile(accessToken, {
      bio: 'Should not save',
      rollName: 'X',
      stateBarCouncil: 'MAH',
      enrolmentNo: 'MAH/1/2020',
      enrolmentYear: 2020,
      available: false,
      stats: {},
    });
    expect(res.status).toBe(400);
    expect(paths(res)).toEqual(
      expect.arrayContaining([
        'rollName',
        'stateBarCouncil',
        'enrolmentNo',
        'enrolmentYear',
        'available',
        'stats',
      ]),
    );
    expect((await getProfile(accessToken)).body.bio).toBeNull();
  });

  it('400 for an empty body', async () => {
    const { accessToken } = await advocate();
    expect((await patchProfile(accessToken, {})).status).toBe(400);
  });

  it('pending: practiceAreas / primaryCourtId → 409 VERIFICATION_PENDING; other fields ok', async () => {
    const { accessToken, user } = await advocate();
    const courtId = await insertCourt();
    await withStatus(user.id, 'pending', courtId);
    for (const body of [{ practiceAreas: ['civil'] }, { primaryCourtId: await insertCourt() }]) {
      const res = await patchProfile(accessToken, { ...body, bio: 'x' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('VERIFICATION_PENDING');
    }
    const ok = await patchProfile(accessToken, {
      bio: 'Pending bio',
      chamberAddress: 'Pune',
      languages: ['Marathi'],
      openToWork: true,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      bio: 'Pending bio',
      practiceAreas: ['criminal'],
      primaryCourt: { id: courtId },
      advocateStatus: 'pending',
    });
  });

  it('not_started / rejected / verified: practiceAreas and court editable', async () => {
    for (const status of ['not_started', 'rejected', 'verified']) {
      await resetState();
      const { accessToken, user } = await advocate();
      if (status !== 'not_started') await withStatus(user.id, status);
      const courtId = await insertCourt();
      const res = await patchProfile(accessToken, {
        practiceAreas: ['family'],
        primaryCourtId: courtId,
      });
      expect(res.status, status).toBe(200);
      expect(res.body.practiceAreas).toEqual(['family']);
    }
  });

  it('court change: audited (actor = advocate), verification stays verified', async () => {
    const { accessToken, user } = await advocate();
    const oldCourt = await insertCourt();
    const newCourt = await insertCourt();
    await withStatus(user.id, 'verified', oldCourt);

    const res = await patchProfile(accessToken, { primaryCourtId: newCourt });
    expect(res.status).toBe(200);
    expect(res.body.advocateStatus).toBe('verified');
    expect(res.body.primaryCourt.id).toBe(newCourt);

    const audits = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'advocate.primary_court_change')
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_type: 'user',
      actor_id: user.id,
      target_type: 'advocate_profile',
      target_id: user.id,
      meta: { before: oldCourt, after: newCourt },
    });

    // Same court again: no new audit row.
    await patchProfile(accessToken, { primaryCourtId: newCourt });
    const again = await db
      .selectFrom('audit_logs')
      .select('id')
      .where('action', '=', 'advocate.primary_court_change')
      .execute();
    expect(again).toHaveLength(1);
  });

  it('only changes the caller', async () => {
    const a = await advocate();
    const b = await advocate();
    await patchProfile(b.accessToken, { chamberAddress: 'B chamber' });
    await patchProfile(a.accessToken, { chamberAddress: 'A chamber' });
    expect((await getProfile(b.accessToken)).body.chamberAddress).toBe('B chamber');
  });
});

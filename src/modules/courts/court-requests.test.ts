import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';

const app = createApp();
let client: string;
let admin: string;

beforeEach(async () => {
  await resetState();
  client = (await signUpWithGoogle(app, { role: 'client' })).accessToken;
  admin = (await signedInAdmin(app, ['moderator'])).accessToken;
});

const BODY = { name: 'Civil Court, Velhe', state: 'Maharashtra', district: 'Pune' };
const ask = (body: object = BODY, token = client) =>
  request(app).post('/v1/court-requests').set(bearer(token)).send(body);
const decide = (id: string, action: string, body: object, token = admin) =>
  request(app).post(`/v1/admin/court-requests/${id}/${action}`).set(bearer(token)).send(body);
const audits = (action: string) =>
  db.selectFrom('audit_logs').selectAll().where('action', '=', action).execute();

describe('POST /v1/court-requests, GET /mine', () => {
  it('asks once, replays the same key, refuses a second pending one, lists only my own', async () => {
    const key = randomUUID();
    const first = await ask().set('Idempotency-Key', key);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ ...BODY, status: 'pending', court: null, city: null });
    expect((await ask().set('Idempotency-Key', key)).body.id).toBe(first.body.id);
    const again = await ask({ ...BODY, name: 'civil court,  VELHE' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('COURT_REQUEST_EXISTS');

    const other = (await signUpWithGoogle(app, { role: 'advocate' })).accessToken;
    expect((await ask(BODY, other)).status).toBe(201);
    const mine = await request(app).get('/v1/court-requests/mine').set(bearer(client));
    expect(mine.body.items.map((i: { id: string }) => i.id)).toEqual([first.body.id]);
    expect(mine.body.nextCursor).toBeNull();
  });

  it('pages newest first', async () => {
    for (const n of ['One Court', 'Two Court', 'Three Court']) await ask({ ...BODY, name: n });
    const get = (q: string) => request(app).get(`/v1/court-requests/mine?${q}`).set(bearer(client));
    const p1 = await get('limit=2');
    const p2 = await get(`limit=2&cursor=${p1.body.nextCursor}`);
    expect([...p1.body.items, ...p2.body.items].map((i: { name: string }) => i.name)).toEqual([
      'Three Court',
      'Two Court',
      'One Court',
    ]);
  });

  it('400 on bad bodies, 401 without a token, 429 after 10 a day', async () => {
    for (const bad of [{}, { name: 'ab', state: 'Goa' }, { ...BODY, extra: 1 }]) {
      const res = await ask(bad);
      expect(res.status).toBe(400);
      expect(res.body.error.details.fields.length).toBeGreaterThan(0);
    }
    expect((await request(app).post('/v1/court-requests').send(BODY)).status).toBe(401);
    expect((await request(app).get('/v1/court-requests/mine')).status).toBe(401);
    for (let i = 0; i < 10; i += 1) {
      expect((await ask({ ...BODY, name: `Court number ${i}` })).status).toBe(201);
    }
    expect((await ask({ ...BODY, name: 'One too many' })).status).toBe(429);
  });
});

describe('admin decisions', () => {
  it('approve creates the court; the user sees it; a second decision → 409', async () => {
    const { id } = (await ask()).body;
    const list = await request(app).get('/v1/admin/court-requests').set(bearer(admin));
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].requestedBy.role).toBe('client');

    expect((await decide(id, 'approve', {})).status).toBe(400); // kind is required
    const ok = await decide(id, 'approve', { kind: 'civil_court' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('approved');
    const mine = await request(app).get('/v1/court-requests/mine').set(bearer(client));
    expect(mine.body.items[0].court).toMatchObject({ name: BODY.name, kind: 'civil_court' });
    const found = await request(app).get('/v1/courts?q=velhe').set(bearer(client));
    expect(found.body.items).toHaveLength(1);
    expect(await audits('court_request.approve')).toHaveLength(1);

    const second = await decide(id, 'reject', { reason: 'changed my mind' });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('COURT_REQUEST_DECIDED');
  });

  it('approve onto an existing name → 409 and stays pending; merge points at it', async () => {
    const { id: courtId } = await db
      .insertInto('courts')
      .values({ name: BODY.name, kind: 'civil_court', state: BODY.state })
      .returning('id')
      .executeTakeFirstOrThrow();
    const { id } = (await ask()).body;
    const clash = await decide(id, 'approve', { kind: 'civil_court' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('COURT_EXISTS');
    expect((await decide(id, 'merge', { courtId: randomUUID() })).status).toBe(400);
    const merged = await decide(id, 'merge', { courtId });
    expect(merged.body).toMatchObject({ status: 'merged', court: { id: courtId } });
    expect(await audits('court_request.merge')).toHaveLength(1);
  });

  it('reject keeps the reason; unknown id → 404; wrong role → 403; no / app token → 401', async () => {
    const { id } = (await ask()).body;
    const verifier = (await signedInAdmin(app, ['verifier'], 'V')).accessToken;
    const reason = { reason: 'Not a court' };
    expect((await decide(id, 'reject', reason, verifier)).status).toBe(403);
    expect((await decide(id, 'reject', reason, client)).status).toBe(401);
    expect((await request(app).get('/v1/admin/court-requests')).status).toBe(401);
    expect((await decide(randomUUID(), 'reject', reason)).status).toBe(404);
    const no = await decide(id, 'reject', reason);
    expect(no.body).toMatchObject({
      status: 'rejected',
      rejectReason: 'Not a court',
      court: null,
    });
    expect(await audits('court_request.reject')).toHaveLength(1);
  });
});

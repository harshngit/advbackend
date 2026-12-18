import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { setFeedModeForTests } from '../feed/feed.gate.js';
import { runNetworkDigest } from '../feed/feed.service.js';

/** Module 18c: follows, connections, suggestions, stats.connections. */
const app = createApp();
beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => setPushProviderForTests(null));
beforeEach(async () => {
  await resetState();
  setFeedModeForTests('on');
});
afterEach(() => setFeedModeForTests(null));

const as = (p: { token: string }) => call(app, p.token);
const adv = (name: string, status = 'verified') =>
  responder(app, null, { name, status, available: false });
const pushes = (p: Person, type: string) =>
  db
    .selectFrom('notifications')
    .select(['title', 'body'])
    .where('user_id', '=', p.id)
    .where('type', '=', type)
    .execute();
const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((x) => x.id);
const stats = async (p: Person) => (await as(p).get('/v1/advocates/me')).body.stats.connections;

describe('follows', () => {
  it('follow / unfollow idempotent; lists; digest; blocks; permissions; FEED_MODE', async () => {
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    const U = await adv('Adv Pending', 'pending');
    const C = await person(app, 'client');
    expect((await as(A).post(`/v1/users/${B.id}/follow`)).status).toBe(204);
    expect((await as(A).post(`/v1/users/${B.id}/follow`)).status).toBe(204);
    expect(ids(await as(U).get(`/v1/users/${B.id}/followers`))).toEqual([A.id]);
    expect(ids(await as(B).get(`/v1/users/${A.id}/following`))).toEqual([B.id]);
    expect((await as(A).post(`/v1/users/${A.id}/follow`)).body.error.code).toBe(
      'CANNOT_FOLLOW_SELF',
    );
    expect((await as(A).post(`/v1/users/${U.id}/follow`)).status).toBe(404); // not verified
    expect((await as(U).post(`/v1/users/${A.id}/follow`)).status).toBe(403);
    expect((await as(C).get(`/v1/users/${A.id}/followers`)).status).toBe(403);
    expect((await request(app).post(`/v1/users/${A.id}/follow`)).status).toBe(401);
    await runNetworkDigest();
    expect(await pushes(B, 'network.follow')).toEqual([
      expect.objectContaining({ title: '1 new follower' }),
    ]);
    expect((await as(A).del(`/v1/users/${B.id}/follow`)).status).toBe(204);
    expect((await as(A).del(`/v1/users/${B.id}/follow`)).status).toBe(204);
    expect(ids(await as(B).get(`/v1/users/${B.id}/followers`))).toEqual([]);
    await as(B).post(`/v1/users/${A.id}/block`);
    expect((await as(A).post(`/v1/users/${B.id}/follow`)).status).toBe(404);
    expect((await as(A).get(`/v1/users/${B.id}/followers`)).status).toBe(404);
    setFeedModeForTests('off');
    expect((await as(A).get(`/v1/users/${A.id}/followers`)).status).toBe(404);
    expect((await as(A).get('/v1/connections')).status).toBe(404);
  });
});

describe('connections', () => {
  it('request → accept: mutual follow, stats.connections, pushes, lists; remove', async () => {
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    const r = await as(A).post('/v1/connections', { userId: B.id });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      status: 'pending',
      direction: 'outgoing',
      person: { id: B.id },
    });
    expect(await pushes(B, 'network.connection_request')).toEqual([
      expect.objectContaining({ title: 'New connection request', body: null }),
    ]);
    const again = await as(A).post('/v1/connections', { userId: B.id });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('REQUEST_PENDING');
    expect(
      (await as(B).post('/v1/connections', { userId: A.id })).body.error.details,
    ).toMatchObject({
      direction: 'incoming',
    });
    expect(ids(await as(B).get('/v1/connections?status=incoming'))).toEqual([r.body.id]);
    expect(ids(await as(A).get('/v1/connections?status=outgoing'))).toEqual([r.body.id]);
    expect((await as(A).post(`/v1/connections/${r.body.id}/accept`)).status).toBe(404); // asker
    const ok = await as(B).post(`/v1/connections/${r.body.id}/accept`);
    expect(ok.body).toMatchObject({ status: 'accepted', direction: 'incoming' });
    expect(await pushes(A, 'network.connection_accepted')).toHaveLength(1);
    expect(await stats(A)).toBe(1);
    expect(await stats(B)).toBe(1);
    expect(ids(await as(A).get(`/v1/users/${A.id}/following`))).toEqual([B.id]);
    expect(ids(await as(A).get(`/v1/users/${A.id}/followers`))).toEqual([B.id]);
    expect((await as(A).post('/v1/connections', { userId: B.id })).body.error.code).toBe(
      'ALREADY_CONNECTED',
    );
    expect(ids(await as(A).get('/v1/connections'))).toEqual([r.body.id]);
    expect((await as(A).del(`/v1/connections/${r.body.id}`)).status).toBe(204);
    expect(await stats(B)).toBe(0);
    // removing does not unfollow
    expect(ids(await as(A).get(`/v1/users/${A.id}/following`))).toEqual([B.id]);
  });

  it('decline blocks a resend for 30 days; the other side may ask; blocks hide; purge report', async () => {
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    const r = await as(A).post('/v1/connections', { userId: B.id });
    expect((await as(B).post(`/v1/connections/${r.body.id}/decline`)).body.status).toBe('declined');
    const again = await as(A).post('/v1/connections', { userId: B.id });
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe('RECENTLY_DECLINED');
    const back = await as(B).post('/v1/connections', { userId: A.id });
    expect(back.status).toBe(201);
    await as(A).post(`/v1/users/${B.id}/block`);
    expect(ids(await as(A).get('/v1/connections?status=incoming'))).toEqual([]);
    expect((await as(A).post(`/v1/connections/${back.body.id}/accept`)).status).toBe(404);
    // a declined pair 31 days ago counts for purge.feed
    const D = await adv('Adv D');
    const d = await as(D).post('/v1/connections', { userId: B.id });
    await as(B).post(`/v1/connections/${d.body.id}/decline`);
    await db
      .updateTable('connections')
      .set({ responded_at: new Date(Date.now() - 31 * 86_400_000) })
      .where('id', '=', d.body.id)
      .execute();
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.feed')!;
    expect(await job.run('report')).toMatchObject({ wouldDeleteDeclinedConnections: 1 });
    expect((await as(D).post('/v1/connections', { userId: B.id })).status).toBe(201);
  });

  it('suggestions: my court or district, verified, not connected, mutual first; test accounts apart', async () => {
    const court = await insertCourt({ name: 'District Court Pune Net', district: 'Pune' });
    const near = await insertCourt({ name: 'Civil Court Pune Net', district: 'Pune' });
    const far = await insertCourt({ name: 'District Court Nagpur Net', district: 'Nagpur' });
    const set = (p: Person, c: string) =>
      db
        .updateTable('advocate_profiles')
        .set({ primary_court_id: c })
        .where('user_id', '=', p.id)
        .execute();
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    const C = await adv('Adv C');
    const F = await adv('Adv Far');
    const U = await adv('Adv Unverified', 'pending');
    const T = await adv('Adv Test');
    for (const [p, c] of [
      [A, court],
      [B, near],
      [C, court],
      [F, far],
      [U, court],
      [T, court],
    ] as const) {
      await set(p, c);
    }
    await db.updateTable('users').set({ is_test_account: true }).where('id', '=', T.id).execute();
    expect(ids(await as(A).get('/v1/connections/suggestions'))).toEqual([B.id, C.id]);
    // C connected to B → for A, C has 0 mutual, B has 0: connect A–B, then C has 1 mutual
    const r = await as(A).post('/v1/connections', { userId: B.id });
    await as(B).post(`/v1/connections/${r.body.id}/accept`);
    const s = await as(C).post('/v1/connections', { userId: B.id });
    await as(B).post(`/v1/connections/${s.body.id}/accept`);
    const out = (await as(A).get('/v1/connections/suggestions')).body.items;
    expect(out).toEqual([expect.objectContaining({ id: C.id, mutualConnections: 1 })]);
    expect((await as(T).post('/v1/connections', { userId: A.id })).status).toBe(404);
  });
});

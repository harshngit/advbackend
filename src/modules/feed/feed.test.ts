import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { setFeedModeForTests } from './feed.gate.js';
import { runNetworkDigest } from './feed.service.js';

/** Module 18b: feed posts, comments, likes, saves, moderation, FEED_MODE. */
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
let n = 0;
const postBody = (over: object = {}) => ({
  body: `Hearing tips for new juniors, part ${++n}.`,
  tags: ['bail', '#Practice'],
  guidelinesAccepted: true,
  ...over,
});
async function post(p: Person, over: object = {}) {
  const r = await as(p).post('/v1/posts', postBody(over));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string } & Record<string, unknown>;
}
const feedIds = async (p: Person, q = '') =>
  ((await as(p).get(`/v1/feed${q}`)).body.items as { id: string }[]).map((x) => x.id);
const pushes = (p: Person, type: string) =>
  db
    .selectFrom('notifications')
    .select(['title', 'body', 'data'])
    .where('user_id', '=', p.id)
    .where('type', '=', type)
    .execute();
async function upload(p: Person, mime = 'image/jpeg') {
  const bytes = Buffer.from(`bytes-${Math.random()}`);
  const t = await as(p).post('/v1/files/uploads', {
    purpose: 'post_media',
    mime,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  expect((await putBytes(app, t.body.uploadUrl, t.body.headers, bytes)).ok).toBe(true);
  expect((await as(p).post(`/v1/files/${t.body.fileId}/complete`)).status).toBe(200);
  return t.body.fileId as string;
}

describe('FEED_MODE and permissions', () => {
  it('off → 404 everywhere; test → test accounts only; on → everyone', async () => {
    const A = await adv('Adv A');
    const T = await adv('Adv Test');
    await db.updateTable('users').set({ is_test_account: true }).where('id', '=', T.id).execute();
    setFeedModeForTests('off');
    expect((await as(A).get('/v1/feed')).status).toBe(404);
    expect((await as(T).post('/v1/posts', postBody())).status).toBe(404);
    expect((await request(app).get('/v1/feed')).status).toBe(401);
    setFeedModeForTests('test');
    expect((await as(A).get('/v1/feed')).status).toBe(404);
    expect((await as(T).get('/v1/feed')).status).toBe(200);
    const tp = await post(T);
    setFeedModeForTests('on');
    expect((await as(A).get('/v1/feed')).status).toBe(200);
    // test ↔ real never see each other
    expect(await feedIds(A)).toEqual([]);
    expect((await as(A).get(`/v1/posts/${tp.id}`)).status).toBe(404);
  });

  it('clients 403; unverified read but cannot act; guidelines once', async () => {
    const A = await adv('Adv A');
    const U = await adv('Adv Pending', 'pending');
    const C = await person(app, 'client');
    expect((await as(C).get('/v1/feed')).status).toBe(403);
    const g = await as(A).get('/v1/feed/guidelines');
    expect(g.body).toEqual({
      version: '2026-12-placeholder',
      text: 'Guidelines coming soon',
      acceptedVersion: null,
    });
    const no = await as(A).post('/v1/posts', postBody({ guidelinesAccepted: undefined }));
    expect(no.status).toBe(422);
    expect(no.body.error.code).toBe('GUIDELINES_NOT_ACCEPTED');
    const p = await post(A);
    expect(p).toMatchObject({ tags: ['bail', 'practice'], likeCount: 0, mine: true });
    expect((await as(A).get('/v1/feed/guidelines')).body.acceptedVersion).toBe(
      '2026-12-placeholder',
    );
    await post(A, { guidelinesAccepted: undefined }); // not asked again
    expect(await feedIds(U)).toHaveLength(2);
    const u = await as(U).post(`/v1/posts/${p.id}/like`);
    expect(u.status).toBe(403);
    expect(u.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    expect((await as(U).post('/v1/posts', postBody())).status).toBe(403);
  });

  it('refuses contact details, ID numbers, swear words, fees; video needs Premium', async () => {
    const A = await adv('Adv A');
    const code = async (body: object) =>
      (await as(A).post('/v1/posts', postBody(body))).body.error?.code;
    expect(await code({ body: 'Call me on 98765 43210 for bail' })).toBe(
      'CONTACT_DETAILS_NOT_ALLOWED',
    );
    expect(await code({ body: 'Write to adv.meera@example.com' })).toBe(
      'CONTACT_DETAILS_NOT_ALLOWED',
    );
    expect(await code({ body: 'Aadhaar 1234 5678 9012 is needed' })).toBe('ID_NUMBERS_NOT_ALLOWED');
    expect(await code({ body: 'This judge is a bastard' })).toBe('LANGUAGE_NOT_ALLOWED');
    expect(await code({ body: 'Notarisation done for ₹500 only' })).toBe(
      'FEES_NOT_ALLOWED_IN_POSTS',
    );
    expect(await code({ body: 'Bail matters, fees 2000/-' })).toBe('FEES_NOT_ALLOWED_IN_POSTS');
    expect(
      await code({ body: 'Order dated 12.03.2024 in RCS 412/2024, Section 138 NI Act.' }),
    ).toBe(undefined);
    const v = await as(A).post('/v1/posts', postBody({ isVideo: true }));
    expect(v.status).toBe(403);
    expect(v.body.error.code).toBe('PREMIUM_REQUIRED');
    const c = await as(A).post('/v1/posts', postBody({ body: undefined }));
    expect(c.status).toBe(400);
  });
});

describe('posts, tabs, likes, saves, comments', () => {
  it('tabs, tag filter, photos, blocks both ways', async () => {
    const court = await insertCourt({ name: 'District Court Pune Feed', district: 'Pune' });
    const other = await insertCourt({ name: 'Civil Court Pune Feed', district: 'Pune' });
    const far = await insertCourt({ name: 'District Court Nagpur Feed', district: 'Nagpur' });
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    const D = await adv('Adv D');
    await db
      .updateTable('advocate_profiles')
      .set({ primary_court_id: court })
      .where('user_id', '=', A.id)
      .execute();
    await db
      .updateTable('advocate_profiles')
      .set({ primary_court_id: other })
      .where('user_id', '=', B.id)
      .execute();
    await db
      .updateTable('advocate_profiles')
      .set({ primary_court_id: far })
      .where('user_id', '=', D.id)
      .execute();
    const photo = await upload(B);
    const pb = await post(B, { tags: ['evidence'], mediaFileIds: [photo] });
    expect((pb.media as { fileId: string }[])[0]!.fileId).toBe(photo);
    const pd = await post(D);
    expect(await feedIds(A)).toEqual([pd.id, pb.id]);
    expect(await feedIds(A, '?tab=district_court')).toEqual([pb.id]);
    expect(await feedIds(A, '?tab=following')).toEqual([]);
    await db.insertInto('follows').values({ follower_id: A.id, followee_id: D.id }).execute();
    expect(await feedIds(A, '?tab=following')).toEqual([pd.id]);
    expect(await feedIds(A, '?tag=evidence')).toEqual([pb.id]);
    // the photo opens for another advocate while the post is up
    expect((await as(A).get(`/v1/files/${photo}/url`)).status).toBe(200);
    // the same photo can't be used twice
    expect((await as(B).post('/v1/posts', postBody({ mediaFileIds: [photo] }))).status).toBe(400);
    // block: both ways, posts + profile tab
    await as(A).post(`/v1/users/${B.id}/block`);
    expect(await feedIds(A)).toEqual([pd.id]);
    expect(await feedIds(B)).toEqual([pd.id, pb.id]); // B still sees B's own post
    expect((await as(B).get(`/v1/posts/${pd.id}`)).status).toBe(200);
    expect((await as(B).get(`/v1/users/${A.id}/posts`)).status).toBe(404);
    expect((await as(A).get(`/v1/files/${photo}/url`)).status).toBe(404);
    expect((await as(D).get(`/v1/users/${B.id}/posts`)).body.items).toHaveLength(1);
  });

  it('likes and saves are idempotent with counts; comments flat, deletable by the post author', async () => {
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    const C = await adv('Adv C');
    const p = await post(A);
    for (let i = 0; i < 2; i += 1)
      expect((await as(B).post(`/v1/posts/${p.id}/like`)).status).toBe(204);
    await as(C).post(`/v1/posts/${p.id}/like`);
    expect((await as(B).get(`/v1/posts/${p.id}`)).body).toMatchObject({
      likeCount: 2,
      likedByMe: true,
    });
    await as(B).del(`/v1/posts/${p.id}/like`);
    await as(B).del(`/v1/posts/${p.id}/like`);
    expect((await as(B).get(`/v1/posts/${p.id}`)).body).toMatchObject({
      likeCount: 1,
      likedByMe: false,
    });
    expect(
      (await as(A).get(`/v1/posts/${p.id}/likes`)).body.items.map((x: { id: string }) => x.id),
    ).toEqual([C.id]);
    await as(B).post(`/v1/posts/${p.id}/save`);
    await as(B).post(`/v1/posts/${p.id}/save`);
    expect((await as(B).get('/v1/me/saved-posts')).body.items).toHaveLength(1);
    await as(B).del(`/v1/posts/${p.id}/save`);
    expect((await as(B).get('/v1/me/saved-posts')).body.items).toHaveLength(0);

    const c1 = await as(B).post(`/v1/posts/${p.id}/comments`, { body: 'Very useful, thank you.' });
    expect(c1.status).toBe(201);
    const c2 = await as(C).post(`/v1/posts/${p.id}/comments`, { body: 'Agreed with this.' });
    expect(
      (await as(C).post(`/v1/posts/${p.id}/comments`, { body: 'mail me x@y.com' })).status,
    ).toBe(422);
    const list = (await as(A).get(`/v1/posts/${p.id}/comments`)).body.items as {
      id: string;
      canDelete: boolean;
    }[];
    expect(list.map((x) => x.id)).toEqual([c1.body.id, c2.body.id]);
    expect(list.every((x) => x.canDelete)).toBe(true);
    expect((await as(C).del(`/v1/comments/${c1.body.id}`)).status).toBe(404);
    expect((await as(A).del(`/v1/comments/${c1.body.id}`)).status).toBe(204);
    expect((await as(B).get(`/v1/posts/${p.id}`)).body.commentCount).toBe(1);
    expect((await as(B).del(`/v1/posts/${p.id}`)).status).toBe(404);
    expect((await as(A).del(`/v1/posts/${p.id}`)).status).toBe(204);
    expect((await as(B).get(`/v1/posts/${p.id}`)).status).toBe(404);
  });

  it('digest: one push per type per hour with counts, never the text; opt-out', async () => {
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    const C = await adv('Adv C');
    const p = await post(A);
    await as(B).post(`/v1/posts/${p.id}/like`);
    await as(C).post(`/v1/posts/${p.id}/like`);
    await as(A).post(`/v1/posts/${p.id}/like`); // own like: no digest
    await as(B).post(`/v1/posts/${p.id}/comments`, { body: 'Nice summary of the steps.' });
    expect(await pushes(A, 'network.likes')).toHaveLength(0);
    expect(await runNetworkDigest()).toEqual({ users: 1, pushes: 2 });
    expect(await pushes(A, 'network.likes')).toEqual([
      expect.objectContaining({ title: '2 new likes on your posts' }),
    ]);
    expect(await pushes(A, 'network.comments')).toEqual([
      expect.objectContaining({ title: '1 new comment on your posts' }),
    ]);
    expect(JSON.stringify(await pushes(A, 'network.comments'))).not.toMatch(/summary/);
    // more in the same hour → no second push
    await as(C).post(`/v1/posts/${p.id}/comments`, { body: 'Thanks for sharing.' });
    await runNetworkDigest();
    expect(await pushes(A, 'network.comments')).toHaveLength(1);
    expect(await runNetworkDigest()).toEqual({ users: 0, pushes: 0 });
  });
});

describe('reports and moderation', () => {
  it('3 reporters hide it; moderator remove (audited, author told) or dismiss (restored)', async () => {
    const A = await adv('Adv A');
    const [R1, R2, R3] = [await adv('Adv R1'), await adv('Adv R2'), await adv('Adv R3')];
    const mod = await signedInAdmin(app, ['moderator']);
    const p = await post(A);
    const q = await post(A);
    expect((await as(A).post(`/v1/posts/${p.id}/report`, { reason: 'spam' })).status).toBe(422);
    const ids: string[] = [];
    for (const r of [R1, R2, R3]) {
      const out = await as(r!).post(`/v1/posts/${p.id}/report`, { reason: 'solicitation' });
      expect(out.status).toBe(201);
      ids.push(out.body.reportId);
    }
    // hidden now: not visible to others, so a repeat report is 404
    expect((await as(R1!).post(`/v1/posts/${p.id}/report`, { reason: 'spam' })).status).toBe(404);
    expect(await feedIds(R1!)).toEqual([q.id]);
    expect((await as(A).get(`/v1/posts/${p.id}`)).body.underReview).toBe(true);
    const view = await call(app, mod.accessToken).get(`/v1/admin/reports/${ids[0]}`);
    expect(view.body.post).toMatchObject({ id: p.id, status: 'hidden', author: { id: A.id } });
    const done = await call(app, mod.accessToken).post(`/v1/admin/reports/${ids[0]}/resolve`, {
      action: 'remove',
    });
    expect(done.status).toBe(200);
    expect((await as(A).get(`/v1/posts/${p.id}`)).status).toBe(404);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', p.id)
      .execute();
    expect(audit.map((a) => a.action)).toContain('post.remove');
    expect(await pushes(A, 'post.removed')).toHaveLength(1);
    const open = await db
      .selectFrom('reports')
      .select('id')
      .where('target_id', '=', p.id)
      .where('status', '=', 'open')
      .execute();
    expect(open).toEqual([]);

    // a comment: hidden by 3, dismissed → back
    const c = await as(R1!).post(`/v1/posts/${q.id}/comments`, { body: 'Good points here.' });
    const rs: string[] = [];
    for (const r of [A, R2, R3]) {
      rs.push(
        (await as(r!).post(`/v1/comments/${c.body.id}/report`, { reason: 'abuse' })).body.reportId,
      );
    }
    expect((await as(A).get(`/v1/posts/${q.id}/comments`)).body.items).toEqual([]);
    expect((await as(A).get(`/v1/posts/${q.id}`)).body.commentCount).toBe(0);
    await call(app, mod.accessToken).post(`/v1/admin/reports/${rs[1]}/resolve`, {
      action: 'dismiss',
    });
    expect((await as(A).get(`/v1/posts/${q.id}/comments`)).body.items).toHaveLength(1);
    expect((await as(A).get(`/v1/posts/${q.id}`)).body.commentCount).toBe(1);
  });

  it('purge.feed report mode only counts', async () => {
    const A = await adv('Adv A');
    const p = await post(A);
    await db
      .updateTable('posts')
      .set({ deleted_at: new Date(Date.now() - 40 * 86_400_000) })
      .where('id', '=', p.id)
      .execute();
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.feed')!;
    expect(await job.run('report')).toMatchObject({ wouldDeletePosts: 1, wouldDeleteComments: 0 });
    expect(await db.selectFrom('posts').select('id').execute()).toHaveLength(1);
    expect(await job.run('delete')).toMatchObject({ posts: 1 });
    expect(await db.selectFrom('posts').select('id').execute()).toHaveLength(0);
  });
});

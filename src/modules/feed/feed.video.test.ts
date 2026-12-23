import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { purgeAccounts } from '../../jobs/purge-accounts.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { runFileCleanup } from '../files/files.cleanup.js';
import { setVideoDiskFreeForTests } from '../files/files.service.js';
import { setFeedModeForTests } from './feed.gate.js';

/** Module 18d: video posts, plan-controlled by videoPostsPerMonth (plans/18d-video-posts.md). */
const app = createApp();
beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => setPushProviderForTests(null));
beforeEach(async () => {
  await resetState();
  setFeedModeForTests('on');
  setVideoDiskFreeForTests(500 * 1024 ** 3); // the real disk of a dev machine may be small
});
afterEach(() => {
  setFeedModeForTests(null);
  setVideoDiskFreeForTests(null);
});

const as = (p: { token: string }) => call(app, p.token);
const adv = (name: string, status = 'verified') =>
  responder(app, null, { name, status, available: false });
const MB = 1024 * 1024;

/** The advocate Free plan (resetState empties plans). `undefined` = key not set at all. */
async function freePlan(video: number | null | undefined, extra: object = {}) {
  await db
    .deleteFrom('plans')
    .where('is_free', '=', true)
    .where('audience', '=', 'advocate')
    .execute();
  const ents: Record<string, unknown> = { storageMb: null, creditsIncluded: 0, ...extra };
  if (video !== undefined) ents.videoPostsPerMonth = video;
  const row = await db
    .insertInto('plans')
    .values({
      name: 'Free',
      price_paise: 0,
      billing_period: 'monthly',
      audience: 'advocate',
      entitlements: JSON.stringify(ents),
      is_free: true,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const ticket = (p: Person, over: object = {}) =>
  as(p).post('/v1/files/uploads', {
    purpose: 'feed_video',
    mime: 'video/mp4',
    sizeBytes: 1000,
    sha256: sha(Buffer.from('x')),
    durationSec: 20,
    ...over,
  });
async function upload(p: Person, purpose: string, mime: string, durationSec?: number) {
  const bytes = Buffer.from(`${purpose}-${Math.random()}-${'v'.repeat(200)}`);
  const t = await as(p).post('/v1/files/uploads', {
    purpose,
    mime,
    sizeBytes: bytes.length,
    sha256: sha(bytes),
    ...(durationSec !== undefined && { durationSec }),
  });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  expect((await putBytes(app, t.body.uploadUrl, t.body.headers, bytes)).ok).toBe(true);
  expect((await as(p).post(`/v1/files/${t.body.fileId}/complete`)).status).toBe(200);
  return { id: t.body.fileId as string, bytes };
}
const videoOf = (p: Person) => upload(p, 'feed_video', 'video/mp4', 30);
const thumbOf = (p: Person) => upload(p, 'feed_video_thumb', 'image/jpeg');
let n = 0;
const body = (over: object = {}) => ({
  body: `Court video tip number ${++n}.`,
  guidelinesAccepted: true,
  ...over,
});
async function videoPost(p: Person, over: object = {}) {
  const v = await videoOf(p);
  const t = await thumbOf(p);
  const r = await as(p).post(
    '/v1/posts',
    body({ videoFileId: v.id, thumbnailFileId: t.id, ...over }),
  );
  return { r, v, t };
}
const fileState = async (id: string) =>
  db.selectFrom('files').select(['deleted_at']).where('id', '=', id).executeTakeFirst();
const bytesUsed = async (p: Person) =>
  Number(
    (
      await db
        .selectFrom('storage_usage')
        .select('bytes_used')
        .where('user_id', '=', p.id)
        .executeTakeFirst()
    )?.bytes_used ?? 0,
  );

describe('videoPostsPerMonth', () => {
  it('missing or 0 → 402 at upload and at post; null → unlimited', async () => {
    const A = await adv('Adv A');
    // no plan row at all, then a Free plan without the key: both = 0 (off)
    for (const setup of [async () => undefined, async () => freePlan(undefined)]) {
      await setup();
      const r = await ticket(A);
      expect(r.status, JSON.stringify(r.body)).toBe(402);
      expect(r.body.error.code).toBe('PLAN_LIMIT_REACHED');
      expect(r.body.error.details).toMatchObject({
        feature: 'videoPostsPerMonth',
        limit: 0,
        used: 0,
      });
    }
    await freePlan(0);
    expect((await ticket(A)).status).toBe(402);
    // files made while allowed, then the plan drops to 0: the post is refused
    await freePlan(null);
    const v = await videoOf(A);
    const t = await thumbOf(A);
    const planId = await freePlan(0);
    const r = await as(A).post('/v1/posts', body({ videoFileId: v.id, thumbnailFileId: t.id }));
    expect(r.status).toBe(402);
    expect(r.body.error.details).toEqual({
      feature: 'videoPostsPerMonth',
      limit: 0,
      used: 0,
      resetsAt: expect.any(String),
      plan: { id: planId, name: 'Free' },
      upgrade: { plansPath: '/v1/plans' },
    });
    await freePlan(null);
    for (let i = 0; i < 3; i += 1) expect((await videoPost(A)).r.status).toBe(201);
    // other keys keep missing = unlimited
    expect((await as(A).post('/v1/posts', body())).status).toBe(201);
  });

  it('a number: monthly count (deleted posts count), 402 payload, resets next month', async () => {
    const A = await adv('Adv A');
    const planId = await freePlan(2);
    const first = await videoPost(A);
    expect(first.r.status).toBe(201);
    expect((await as(A).del(`/v1/posts/${first.r.body.id}`)).status).toBe(204);
    expect((await videoPost(A)).r.status).toBe(201);
    const third = await ticket(A);
    expect(third.status).toBe(402);
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    expect(third.body.error.details).toEqual({
      feature: 'videoPostsPerMonth',
      limit: 2,
      used: 2,
      resetsAt: next,
      plan: { id: planId, name: 'Free' },
      upgrade: { plansPath: '/v1/plans' },
    });
    // photo posts are not counted
    expect((await as(A).post('/v1/posts', body())).status).toBe(201);
    // last month's videos no longer count
    await db
      .updateTable('posts')
      .set({ created_at: sql<Date>`date_trunc('month', now()) - interval '1 day'` })
      .where('author_id', '=', A.id)
      .execute();
    expect((await videoPost(A)).r.status).toBe(201);
  });

  it('admin plans: missing key stored as 0; null kept; shown in /v1/plans/me', async () => {
    const sup = await signedInAdmin(app, ['super']);
    const mk = (entitlements: object) =>
      call(app, sup.accessToken).post('/v1/admin/plans', {
        name: `Adv ${++n}`,
        pricePaise: 49900,
        billingPeriod: 'monthly',
        audience: 'advocate',
        entitlements,
      });
    const a = await mk({ jobPostsPerMonth: 5 });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.entitlements).toMatchObject({ videoPostsPerMonth: 0, jobPostsPerMonth: 5 });
    expect(
      (await mk({ videoPostsPerMonth: null })).body.entitlements.videoPostsPerMonth,
    ).toBeNull();
    expect((await mk({ videoPostsPerMonth: 3 })).body.entitlements.videoPostsPerMonth).toBe(3);
    expect((await mk({ videoPostsPerMonth: -1 })).status).toBe(400);
    const client = await call(app, sup.accessToken).post('/v1/admin/plans', {
      name: 'Client plan',
      pricePaise: 100,
      billingPeriod: 'monthly',
      audience: 'client',
      entitlements: { videoPostsPerMonth: 1 },
    });
    expect(client.status).toBe(400);
    const A = await adv('Adv A');
    await freePlan(undefined);
    const me = await as(A).get('/v1/plans/me');
    expect(JSON.stringify(me.body)).toContain('videoPostsPerMonth');
  });
});

describe('video files', () => {
  it('mp4 only, 50 MB, durationSec 1–60 required; thumbnail images; advocates only', async () => {
    const A = await adv('Adv A');
    await freePlan(null);
    const bad = async (over: object, path: string) => {
      const r = await ticket(A, over);
      expect(r.status, `${JSON.stringify(over)} ${JSON.stringify(r.body)}`).toBe(400);
      expect(r.body.error.details.fields[0].path).toBe(path);
    };
    await bad({ mime: 'video/quicktime' }, 'mime');
    await bad({ sizeBytes: 50 * MB + 1 }, 'sizeBytes');
    await bad({ durationSec: undefined }, 'durationSec');
    await bad({ durationSec: 61 }, 'durationSec');
    await bad({ durationSec: 0 }, 'durationSec');
    expect((await ticket(A, { sizeBytes: 50 * MB, durationSec: 60 })).status).toBe(201);
    const gif = await ticket(A, {
      purpose: 'feed_video_thumb',
      mime: 'image/gif',
      durationSec: undefined,
    });
    expect(gif.status).toBe(400);
    const big = await ticket(A, {
      purpose: 'feed_video_thumb',
      mime: 'image/jpeg',
      sizeBytes: 5 * MB + 1,
      durationSec: undefined,
    });
    expect(big.status).toBe(400);
    const C = await person(app, 'client');
    expect((await ticket(C)).status).toBe(403);
  });

  it('storage: counted toward the quota and the storageMb entitlement', async () => {
    const A = await adv('Adv A');
    await freePlan(null);
    const v = await videoOf(A);
    const t = await thumbOf(A);
    expect(await bytesUsed(A)).toBe(v.bytes.length + t.bytes.length);
    await freePlan(null, { storageMb: 0 });
    const r = await ticket(A);
    expect(r.status).toBe(402);
    expect(r.body.error.details.feature).toBe('storageMb');
  });

  it('low disk: new videos 503 STORAGE_TEMPORARILY_UNAVAILABLE, admins told once a day; photos fine', async () => {
    const A = await adv('Adv A');
    await freePlan(null);
    await signedInAdmin(app, ['super']);
    await signedInAdmin(app, ['moderator']);
    setVideoDiskFreeForTests(10 * 1024 ** 3);
    for (let i = 0; i < 2; i += 1) {
      const r = await ticket(A);
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe('STORAGE_TEMPORARILY_UNAVAILABLE');
    }
    const alerts = await db
      .selectFrom('admin_notifications')
      .select(['title', 'data'])
      .where('type', '=', 'storage.video_low_disk')
      .execute();
    expect(alerts).toHaveLength(1); // the super only, once
    expect(alerts[0]!.data).toEqual({ freeGb: 10, minGb: 30 });
    expect((await upload(A, 'post_media', 'image/jpeg')).id).toBeTruthy();
    expect((await thumbOf(A)).id).toBeTruthy();
    setVideoDiskFreeForTests(31 * 1024 ** 3);
    expect((await ticket(A)).status).toBe(201);
  });
});

describe('video posts', () => {
  it('posted with a thumbnail; others see signed links that download; images OR video', async () => {
    const A = await adv('Adv A');
    const B = await adv('Adv B');
    await freePlan(null);
    const { r, v, t } = await videoPost(A);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.media).toEqual([]);
    expect(r.body.video).toMatchObject({
      fileId: v.id,
      mime: 'video/mp4',
      durationSec: 30,
      thumbnail: { fileId: t.id, mime: 'image/jpeg' },
    });
    const seen = (await as(B).get('/v1/feed')).body.items[0];
    expect(seen.id).toBe(r.body.id);
    for (const [link, bytes] of [
      [seen.video.url, v.bytes],
      [seen.video.thumbnail.url, t.bytes],
    ] as const) {
      const u = new URL(link as string);
      const got = await request(app)
        .get(u.pathname + u.search)
        .buffer(true);
      expect(got.status).toBe(200);
      expect(Buffer.from(got.body as Buffer).equals(bytes)).toBe(true);
    }
    const url = await as(B).get(`/v1/files/${v.id}/url`);
    expect(url.status).toBe(200);
    // a client can't read it
    const C = await person(app, 'client');
    expect((await as(C).get(`/v1/files/${v.id}/url`)).status).toBe(404);

    // the rules
    const v2 = await videoOf(A);
    const t2 = await thumbOf(A);
    const photo = await upload(A, 'post_media', 'image/jpeg');
    const no = async (over: object, path: string) => {
      const x = await as(A).post('/v1/posts', body(over));
      expect(x.status, `${path} ${JSON.stringify(x.body)}`).toBe(400);
      expect(x.body.error.details.fields[0].path).toBe(path);
    };
    await no(
      { videoFileId: v2.id, thumbnailFileId: t2.id, mediaFileIds: [photo.id] },
      'mediaFileIds',
    );
    await no({ videoFileId: v2.id }, 'thumbnailFileId');
    await no({ thumbnailFileId: t2.id }, 'videoFileId');
    await no({ videoFileId: v2.id, thumbnailFileId: t2.id, isVideo: true }, 'isVideo');
    await no({ videoFileId: photo.id, thumbnailFileId: t2.id }, 'videoFileId');
    await no({ videoFileId: v2.id, thumbnailFileId: photo.id }, 'thumbnailFileId');
    await no({ videoFileId: v.id, thumbnailFileId: t2.id }, 'videoFileId'); // already used
    // someone else's file → 404
    const bv = await videoOf(B);
    expect(
      (await as(A).post('/v1/posts', body({ videoFileId: bv.id, thumbnailFileId: t2.id }))).status,
    ).toBe(404);
    // caption auto-checks apply
    const phone = await as(A).post(
      '/v1/posts',
      body({ body: 'Call me on 9876543210', videoFileId: v2.id, thumbnailFileId: t2.id }),
    );
    expect(phone.status).toBe(422);
    expect(phone.body.error.code).toBe('CONTACT_DETAILS_NOT_ALLOWED');
    // no caption is fine
    const bare = await as(A).post('/v1/posts', {
      guidelinesAccepted: true,
      videoFileId: v2.id,
      thumbnailFileId: t2.id,
    });
    expect(bare.status).toBe(201);
  });

  it('FEED_MODE, clients 403, unverified read only, test ↔ real isolation', async () => {
    const A = await adv('Adv A');
    const U = await adv('Adv Pending', 'pending');
    const T = await adv('Adv Test');
    await db.updateTable('users').set({ is_test_account: true }).where('id', '=', T.id).execute();
    await freePlan(null);
    const { r } = await videoPost(A);
    expect(r.status).toBe(201);
    expect(((await as(U).get('/v1/feed')).body.items as { id: string }[]).map((x) => x.id)).toEqual(
      [r.body.id],
    );
    const uv = await videoOf(U);
    const ut = await thumbOf(U);
    const up = await as(U).post('/v1/posts', body({ videoFileId: uv.id, thumbnailFileId: ut.id }));
    expect(up.status).toBe(403);
    expect(up.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    const C = await person(app, 'client');
    expect((await as(C).get('/v1/feed')).status).toBe(403);
    expect((await as(C).post('/v1/posts', body())).status).toBe(403);
    // test world
    const tp = await videoPost(T);
    expect(tp.r.status).toBe(201);
    expect(((await as(A).get('/v1/feed')).body.items as { id: string }[]).map((x) => x.id)).toEqual(
      [r.body.id],
    );
    expect((await as(A).get(`/v1/posts/${tp.r.body.id}`)).status).toBe(404);
    setFeedModeForTests('test');
    expect((await as(A).get('/v1/feed')).status).toBe(404);
    expect((await as(T).get('/v1/feed')).status).toBe(200);
    setFeedModeForTests('off');
    const off = await videoPost(T).catch(() => null);
    expect(off === null || off.r.status === 404).toBe(true);
    expect((await as(T).post('/v1/posts', body())).status).toBe(404);
  });

  it('3 reports hide it; moderator remove → video + thumbnail released, then cleaned up', async () => {
    const A = await adv('Adv A');
    const [R1, R2, R3] = [await adv('Adv R1'), await adv('Adv R2'), await adv('Adv R3')];
    const mod = await signedInAdmin(app, ['moderator']);
    await freePlan(null);
    const { r, v, t } = await videoPost(A);
    const before = await bytesUsed(A);
    const ids: string[] = [];
    for (const x of [R1, R2, R3]) {
      const out = await as(x!).post(`/v1/posts/${r.body.id}/report`, { reason: 'abuse' });
      expect(out.status).toBe(201);
      ids.push(out.body.reportId);
    }
    expect((await as(R1!).get(`/v1/posts/${r.body.id}`)).status).toBe(404);
    expect((await as(R1!).get(`/v1/files/${v.id}/url`)).status).toBe(404);
    expect((await fileState(v.id))?.deleted_at).toBeNull(); // hidden only: kept for the decision
    const done = await call(app, mod.accessToken).post(`/v1/admin/reports/${ids[0]}/resolve`, {
      action: 'remove',
    });
    expect(done.status).toBe(200);
    expect((await fileState(v.id))?.deleted_at).not.toBeNull();
    expect((await fileState(t.id))?.deleted_at).not.toBeNull();
    expect(await bytesUsed(A)).toBe(before - v.bytes.length - t.bytes.length);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', r.body.id)
      .execute();
    expect(audit.map((a) => a.action)).toContain('post.remove');
    await runFileCleanup();
    expect(await fileState(v.id)).toBeUndefined();
    expect(await fileState(t.id)).toBeUndefined();
  });

  it('author delete releases the files; account purge and purge.feed cover video posts', async () => {
    const A = await adv('Adv A');
    await freePlan(null);
    const one = await videoPost(A);
    expect((await as(A).del(`/v1/posts/${one.r.body.id}`)).status).toBe(204);
    expect((await fileState(one.v.id))?.deleted_at).not.toBeNull();
    expect((await fileState(one.t.id))?.deleted_at).not.toBeNull();
    // purge.feed: report mode counts first, then deletes the row
    await db
      .updateTable('posts')
      .set({ deleted_at: new Date(Date.now() - 40 * 86_400_000) })
      .where('id', '=', one.r.body.id)
      .execute();
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.feed')!;
    expect(await job.run('report')).toMatchObject({ wouldDeletePosts: 1 });
    expect(await job.run('delete')).toMatchObject({ posts: 1 });
    // account purge: the author's live video files are soft-deleted with the account
    const B = await adv('Adv B');
    const two = await videoPost(B);
    expect(two.r.status).toBe(201);
    await db
      .updateTable('users')
      .set({ deletion_requested_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', B.id)
      .execute();
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });
    const left = await db
      .selectFrom('files')
      .select('id')
      .where('id', 'in', [two.v.id, two.t.id])
      .where('deleted_at', 'is', null)
      .execute();
    expect(left).toEqual([]);
  });
});

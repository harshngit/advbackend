import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import {
  containsSecret,
  heicWithMetadata,
  jpegWithMetadata,
  pngWithMetadata,
  webpWithMetadata,
} from '../../../tests/helpers/images.js';
import {
  call,
  northKm,
  person,
  PUNE,
  responder,
  type Person,
} from '../../../tests/helpers/people.js';
import { getBytes, putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { purgeAccounts } from '../../jobs/purge-accounts.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import type { PushMessage } from '../../lib/providers/types.js';
import { setVideoDiskFreeForTests } from '../files/files.service.js';
import { onSosEmit } from './sos.realtime.js';

const app = createApp();
const MB = 1024 * 1024;
const pushes: PushMessage[] = [];
const emits: { rooms: string[]; event: string; data: Record<string, unknown> }[] = [];

beforeAll(() => {
  setPushProviderForTests({
    name: 'log',
    send: async (m) => {
      pushes.push(m);
      return { ok: true, messageId: `m-${pushes.length}` };
    },
  });
  onSosEmit((rooms, event, data) =>
    emits.push({ rooms, event, data: data as Record<string, unknown> }),
  );
});
afterAll(() => setPushProviderForTests(null));
beforeEach(async () => {
  await resetState();
  pushes.length = 0;
  emits.length = 0;
  setVideoDiskFreeForTests(500 * 1024 ** 3); // the real disk of a dev machine may be small
});
afterEach(() => setVideoDiskFreeForTests(null));

const LOC = { lat: PUNE.lat, lng: PUNE.lng, accuracyM: 15 };

async function raiseActive(c: Person, body: Record<string, unknown> = {}) {
  const res = await call(app, c.token).post('/v1/sos', { category: 'A', location: LOC, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.incident.id as string;
  expect((await call(app, c.token).post(`/v1/sos/${id}/send-now`)).status).toBe(200);
  return id;
}

const ticket = (p: Person, purpose: string, mime: string, sizeBytes: number, extra = {}) =>
  call(app, p.token).post('/v1/files/uploads', {
    purpose,
    mime,
    sizeBytes,
    sha256: 'c'.repeat(64),
    ...extra,
  });

/** Upload + complete; returns the file id. */
async function upload(p: Person, purpose: string, mime: string, bytes: Buffer, extra = {}) {
  const t = await call(app, p.token).post('/v1/files/uploads', {
    purpose,
    mime,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...extra,
  });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  const put = await putBytes(app, t.body.uploadUrl, t.body.headers, bytes);
  expect(put.ok, put.body.toString()).toBe(true);
  expect((await call(app, p.token).post(`/v1/files/${t.body.fileId}/complete`)).status).toBe(200);
  return t.body.fileId as string;
}
const photo = (p: Person) => upload(p, 'sos_image', 'image/jpeg', jpegWithMetadata());
const video = (p: Person, bytes = Buffer.from(`video-${Math.random()}`)) =>
  upload(p, 'sos_video', 'video/mp4', bytes);
const thumb = (p: Person) => upload(p, 'sos_video_thumb', 'image/png', pngWithMetadata());

// ---------------------------------------------------------------------------------------------
describe('SOS message photos + video', () => {
  it('privacy: before accept only counts; after accept every link opens; photo metadata gone; admin counts only', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const p1 = await photo(c);
    const p2 = await upload(c, 'sos_image', 'image/heic', heicWithMetadata());
    const v = await video(c);
    const t = await thumb(c);
    const id = await raiseActive(c, {
      message: {
        text: 'Help at gate',
        imageFileIds: [p1, p2],
        videoFileId: v,
        videoThumbFileId: t,
      },
    });

    const brief = await call(app, a.token).get(`/v1/sos/${id}/brief`);
    expect(brief.body).toMatchObject({
      hasMessage: true,
      messageType: 'text',
      imageCount: 2,
      hasVideo: true,
    });
    expect(JSON.stringify(brief.body)).not.toMatch(/url|Help at gate/);
    // Alerted, not answered yet: the full message with working links (to decide before accepting).
    const pre = await call(app, a.token).get(`/v1/sos/${id}/message`);
    expect(pre.status).toBe(200);
    expect(pre.body).toMatchObject({ text: 'Help at gate', imageCount: 2, hasVideo: true });
    for (const url of [...pre.body.images.map((x: { url: string }) => x.url), pre.body.video.url]) {
      expect((await getBytes(app, url)).status).toBe(200);
    }

    const acc = await call(app, a.token).post(`/v1/sos/${id}/accept`);
    expect(acc.status).toBe(200);
    expect(acc.body.message).toMatchObject({
      imageCount: 2,
      hasVideo: true,
      images: [
        { fileId: p1, mime: 'image/jpeg', url: expect.any(String) },
        { fileId: p2, mime: 'image/heic', url: expect.any(String) },
      ],
      video: { fileId: v, mime: 'video/mp4', thumbnail: { mime: 'image/png' } },
    });
    const m = acc.body.message;
    for (const url of [m.images[0].url, m.images[1].url, m.video.url, m.video.thumbnail.url]) {
      const got = await getBytes(app, url);
      expect(got.status).toBe(200);
      expect(containsSecret(got.body)).toBe(false); // GPS / device blanked
    }
    const jpeg = await getBytes(app, m.images[0].url);
    expect(jpeg.body.length).toBe(jpegWithMetadata().length);
    expect(jpeg.body.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    // At rest it is encrypted: the stored bytes are not the photo.
    const stored = await db
      .selectFrom('files')
      .select(['encrypted', 'bucket'])
      .where('id', 'in', [p1, p2, v, t])
      .execute();
    expect(stored.every((f) => f.encrypted && f.bucket === 'verification')).toBe(true);

    const mod = await signedInAdmin(app, ['moderator']);
    const admin = await call(app, mod.accessToken).get(`/v1/admin/sos/${id}`);
    expect(admin.body).toMatchObject({ hasMessage: true, imageCount: 2, hasVideo: true });
    expect(JSON.stringify(admin.body)).not.toMatch(/\/v1\/files\/|Help at gate/);
    expect(JSON.stringify(pushes)).not.toMatch(/\/v1\/files\//);
    const events = await db
      .selectFrom('sos_events')
      .select('data')
      .where('incident_id', '=', id)
      .execute();
    expect(JSON.stringify(events)).not.toMatch(/\/v1\/files\/|Help at gate/);
    const audits = await db.selectFrom('audit_logs').select('meta').execute();
    expect(JSON.stringify(audits)).not.toMatch(/\/v1\/files\/|Help at gate/);
  }, 90_000);

  it('PNG and WebP photos are cleaned too; a file that is not a real image is refused (422)', async () => {
    const c = await person(app, 'client');
    for (const [mime, bytes] of [
      ['image/png', pngWithMetadata()],
      ['image/webp', webpWithMetadata()],
    ] as const) {
      const id = await upload(c, 'sos_image', mime, bytes);
      const f = await db
        .selectFrom('files')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const { readDecrypted, toStoredFile } = await import('../../lib/storage.js');
      expect(containsSecret(await readDecrypted(toStoredFile(f)))).toBe(false);
    }
    const fake = Buffer.from('this is not a picture at all');
    const t = await call(app, c.token).post('/v1/files/uploads', {
      purpose: 'sos_image',
      mime: 'image/jpeg',
      sizeBytes: fake.length,
      sha256: createHash('sha256').update(fake).digest('hex'),
    });
    const put = await putBytes(app, t.body.uploadUrl, t.body.headers, fake);
    expect(put.status).toBe(422);
    expect(put.body.toString()).toContain('IMAGE_INVALID');
  });

  it('limits: 6th photo refused, 16 MB photo and 101 MB video refused, long video OK, wrong types refused', async () => {
    const c = await person(app, 'client');
    expect((await ticket(c, 'sos_image', 'image/jpeg', 15 * MB)).status).toBe(201);
    const big = await ticket(c, 'sos_image', 'image/jpeg', 16 * MB);
    expect(big.status).toBe(400);
    expect(big.body.error.details.fields[0].path).toBe('sizeBytes');
    expect((await ticket(c, 'sos_video', 'video/mp4', 100 * MB)).status).toBe(201);
    expect((await ticket(c, 'sos_video', 'video/mp4', 101 * MB)).status).toBe(400);
    expect(
      (await ticket(c, 'sos_video', 'video/quicktime', MB, { durationSec: 7200 })).status,
    ).toBe(201);
    expect((await ticket(c, 'sos_video', 'video/3gpp', MB)).status).toBe(201);
    expect((await ticket(c, 'sos_video', 'video/webm', MB)).status).toBe(400);
    expect((await ticket(c, 'sos_image', 'image/gif', MB)).status).toBe(400);
    // Not counted in storage.
    const usage = await db
      .selectFrom('storage_usage')
      .select('bytes_used')
      .where('user_id', '=', c.id)
      .executeTakeFirst();
    expect(Number(usage?.bytes_used ?? 0)).toBe(0);

    const photos = [];
    for (let k = 0; k < 6; k++) photos.push(await photo(c));
    const id = await raiseActive(c);
    const six = await call(app, c.token).post(`/v1/sos/${id}/message`, { imageFileIds: photos });
    expect(six.status).toBe(400);
    expect(six.body.error.details.fields[0].path).toBe('imageFileIds');
    const five = await call(app, c.token).post(`/v1/sos/${id}/message`, {
      imageFileIds: photos.slice(0, 5),
    });
    expect(five.status).toBe(200);
    expect(five.body.imageCount).toBe(5);
    const add = await call(app, c.token).post(`/v1/sos/${id}/message/images`, {
      fileId: photos[5],
    });
    expect(add.status).toBe(422);
    expect(add.body.error.code).toBe('SOS_MESSAGE_IMAGE_LIMIT');
    // A video is not a photo, a photo is not a video.
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/message`, { videoFileId: photos[0] })).status,
    ).toBe(400);
  });

  it('add / remove one photo; replace video drops the old one; socket + push on every change', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const id = await raiseActive(c, { message: { text: 'Need help' } });
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    pushes.length = 0;
    emits.length = 0;

    const p1 = await photo(c);
    const p2 = await photo(c);
    const r1 = await call(app, c.token).post(`/v1/sos/${id}/message/images`, { fileId: p1 });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ imageCount: 1, text: 'Need help' }); // text stays
    await call(app, c.token).post(`/v1/sos/${id}/message/images`, { fileId: p2 });
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/message/images`, { fileId: p2 })).body
        .imageCount,
    ).toBe(2); // the same photo again: no change
    const del = await call(app, c.token).del(`/v1/sos/${id}/message/images/${p1}`);
    expect(del.status).toBe(200);
    expect(del.body.images.map((x: { fileId: string }) => x.fileId)).toEqual([p2]);
    const dropped = await db
      .selectFrom('files')
      .select('deleted_at')
      .where('id', '=', p1)
      .executeTakeFirstOrThrow();
    expect(dropped.deleted_at).not.toBeNull();
    expect((await call(app, c.token).del(`/v1/sos/${id}/message/images/${p1}`)).status).toBe(404);

    const v1 = await video(c);
    const t1 = await thumb(c);
    await call(app, c.token).post(`/v1/sos/${id}/message`, {
      videoFileId: v1,
      videoThumbFileId: t1,
    });
    const v2 = await video(c);
    const r = await call(app, c.token).post(`/v1/sos/${id}/message`, { videoFileId: v2 });
    expect(r.body.video).toMatchObject({ fileId: v2, thumbnail: null });
    const old = await db
      .selectFrom('files')
      .select(['id', 'deleted_at'])
      .where('id', 'in', [v1, t1])
      .execute();
    expect(old.every((f) => f.deleted_at !== null)).toBe(true);
    const off = await call(app, c.token).post(`/v1/sos/${id}/message`, { videoFileId: null });
    expect(off.body).toMatchObject({ hasVideo: false, video: null, imageCount: 1 });
    // A still image alone needs a video.
    const lonely = await call(app, c.token).post(`/v1/sos/${id}/message`, {
      videoThumbFileId: await thumb(c),
    });
    expect(lonely.status).toBe(400);

    // Each change: one sos:message to the accepted advocate + a push without content.
    const ev = emits.filter((e) => e.event === 'sos:message');
    expect(ev.length).toBe(7);
    expect(ev.every((e) => e.rooms.join() === `user:${a.id}`)).toBe(true);
    const push = pushes.filter((m) => m.data.type === 'sos.message');
    expect(push.length).toBe(7);
    expect(push.every((m) => m.title === 'New SOS message')).toBe(true);
    expect(JSON.stringify(push)).not.toMatch(/\/v1\/files\/|Need help/);
  });

  it('before accept: alerted advocates get live changes; declined / after the end 404; accepted + requester keep it after the end', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const b = await responder(app, northKm(0.7));
    const d = await responder(app, northKm(0.9));
    const never = await responder(app, northKm(40));
    const id = await raiseActive(c, { message: { text: 'Need help' } });
    emits.length = 0;
    pushes.length = 0;

    // A photo finishes uploading after the alert: alerted advocates get sos:message on their room.
    const p1 = await photo(c);
    await call(app, c.token).post(`/v1/sos/${id}/message/images`, { fileId: p1 });
    const ev = emits.filter((e) => e.event === 'sos:message');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.rooms.sort()).toEqual([a, b, d].map((x) => `user:${x.id}`).sort());
    expect((ev[0]!.data.message as { imageCount: number }).imageCount).toBe(1);
    expect(pushes.filter((m) => m.data.type === 'sos.message')).toHaveLength(0); // push: accepted only
    const got = await call(app, b.token).get(`/v1/sos/${id}/message`);
    expect(got.status).toBe(200);
    expect((await getBytes(app, got.body.images[0].url)).status).toBe(200);
    expect((await call(app, never.token).get(`/v1/sos/${id}/message`)).status).toBe(404);

    // Declined: 404, and no more live changes.
    expect((await call(app, d.token).post(`/v1/sos/${id}/decline`, {})).status).toBe(204);
    expect((await call(app, d.token).get(`/v1/sos/${id}/message`)).status).toBe(404);
    expect((await call(app, a.token).post(`/v1/sos/${id}/accept`)).status).toBe(200);
    emits.length = 0;
    await call(app, c.token).post(`/v1/sos/${id}/message`, { text: 'Now at gate 2' });
    const ev2 = emits.filter((e) => e.event === 'sos:message');
    expect(ev2[0]!.rooms.sort()).toEqual([a, b].map((x) => `user:${x.id}`).sort());

    // Ended: the alerted-only advocate 404; the accepted one and the requester keep it, fresh links.
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' }))
        .status,
    ).toBe(200);
    expect((await call(app, b.token).get(`/v1/sos/${id}/message`)).status).toBe(404);
    for (const p of [a, c]) {
      const m = await call(app, p.token).get(`/v1/sos/${id}/message`);
      expect(m.status).toBe(200);
      expect(m.body).toMatchObject({ text: 'Now at gate 2', imageCount: 1 });
      expect((await getBytes(app, m.body.images[0].url)).status).toBe(200);
      const view = await call(app, p.token).get(`/v1/sos/${id}`);
      expect(view.body.incident).toMatchObject({
        hasMessage: true,
        message: { text: 'Now at gate 2' },
      });
    }
  }, 90_000);

  it('rules: only the creator, only while open; someone else’s file 404', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const id = await raiseActive(c);
    const mine = await photo(c);
    const theirs = await photo(await person(app, 'client'));
    expect(
      (await call(app, a.token).post(`/v1/sos/${id}/message/images`, { fileId: mine })).status,
    ).toBe(404);
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/message/images`, { fileId: theirs })).status,
    ).toBe(404);
    await call(app, c.token).post(`/v1/sos/${id}/message/images`, { fileId: mine });
    expect((await call(app, a.token).del(`/v1/sos/${id}/message/images/${mine}`)).status).toBe(404);
    expect(
      (await call(app, '').post(`/v1/sos/${id}/message/images`, { fileId: mine })).status,
    ).toBe(401);
    await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/message/images`, { fileId: await photo(c) }))
        .status,
    ).toBe(409);
    expect((await call(app, c.token).del(`/v1/sos/${id}/message/images/${mine}`)).status).toBe(409);
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/message`, { videoFileId: null })).status,
    ).toBe(409);
  });

  it('large video: streamed back (no byte ranges) with the exact bytes', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const bytes = Buffer.alloc(11 * MB);
    for (let k = 0; k < bytes.length; k += 4096) bytes[k] = k % 251;
    const v = await video(c, bytes);
    const id = await raiseActive(c, { message: { videoFileId: v } });
    const acc = await call(app, a.token).post(`/v1/sos/${id}/accept`);
    const got = await getBytes(app, acc.body.message.video.url);
    expect(got.status).toBe(200);
    expect(got.headers['accept-ranges']).toBe('none');
    expect(got.body.equals(bytes)).toBe(true);
  });

  it('low disk: new SOS videos refused with 507 + one admin alert; photos still work', async () => {
    const c = await person(app, 'client');
    await signedInAdmin(app, ['super']);
    setVideoDiskFreeForTests(4 * 1024 ** 3);
    const r = await ticket(c, 'sos_video', 'video/mp4', MB);
    expect(r.status).toBe(507);
    expect(r.body.error.code).toBe('SOS_MEDIA_STORAGE_LOW');
    await ticket(c, 'sos_video', 'video/mp4', MB);
    const alerts = await db
      .selectFrom('admin_notifications')
      .select('id')
      .where('type', '=', 'storage.sos_video_low_disk')
      .execute();
    expect(alerts).toHaveLength(1);
    expect((await ticket(c, 'sos_image', 'image/jpeg', MB)).status).toBe(201);
    expect((await ticket(c, 'sos_audio', 'audio/mp4', MB)).status).toBe(201);
  });

  it('account purge removes the photos and the video; never in the 7-year summary', async () => {
    const c = await person(app, 'client');
    const p = await photo(c);
    const v = await video(c);
    const t = await thumb(c);
    const id = await raiseActive(c, {
      message: { imageFileIds: [p], videoFileId: v, videoThumbFileId: t },
    });
    await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    await db
      .updateTable('users')
      .set({ deletion_requested_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', c.id)
      .execute();
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });
    const files = await db
      .selectFrom('files')
      .select('deleted_at')
      .where('id', 'in', [p, v, t])
      .execute();
    expect(files.every((f) => f.deleted_at !== null)).toBe(true);
    const summaries = await db.selectFrom('sos_incident_summaries').selectAll().execute();
    expect(summaries).toHaveLength(1);
    expect(JSON.stringify(summaries)).not.toMatch(/image|video|message/);
  });
});

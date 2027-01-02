import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import {
  call,
  northKm,
  person,
  PUNE,
  responder,
  type Person,
} from '../../../tests/helpers/people.js';
import { putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { setSosRingsForTests, SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { purgeAccounts } from '../../jobs/purge-accounts.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import type { PushMessage } from '../../lib/providers/types.js';
import { processLive } from './sos.alerting.js';
import { onSosEmit } from './sos.realtime.js';

const app = createApp();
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
});
afterEach(() => setSosRingsForTests(null));

const LOC = { lat: PUNE.lat, lng: PUNE.lng, accuracyM: 15 };
const TEXT = 'My landlord locked me out with my papers inside';

async function raiseActive(c: Person, body: Record<string, unknown> = {}) {
  const res = await call(app, c.token).post('/v1/sos', { category: 'A', location: LOC, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.incident.id as string;
  expect((await call(app, c.token).post(`/v1/sos/${id}/send-now`)).status).toBe(200);
  return id;
}
const ring = async (id: string) =>
  (
    await db
      .selectFrom('sos_incidents')
      .select(['current_band_km', 'band_started_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).current_band_km;
async function nextStep(id: string) {
  await db
    .updateTable('sos_incidents')
    .set({ band_started_at: sql<Date>`now() - make_interval(secs => ${SOS.ringStepSec + 1})` })
    .where('id', '=', id)
    .execute();
  await processLive(id);
}
const alerted = async (id: string) =>
  db
    .selectFrom('sos_responders')
    .select(['advocate_id', 'band_km'])
    .where('incident_id', '=', id)
    .execute();

async function uploadAudio(p: Person, over: Record<string, unknown> = {}) {
  const bytes = Buffer.from(`audio-${Math.random()}`);
  const t = await call(app, p.token).post('/v1/files/uploads', {
    purpose: 'sos_audio',
    mime: 'audio/mp4',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    durationSec: 20,
    ...over,
  });
  if (t.status !== 201) return { status: t.status, id: null as string | null };
  expect((await putBytes(app, t.body.uploadUrl, t.body.headers, bytes)).ok).toBe(true);
  expect((await call(app, p.token).post(`/v1/files/${t.body.fileId}/complete`)).status).toBe(200);
  return { status: 201, id: t.body.fileId as string };
}

// ---------------------------------------------------------------------------------------------
describe('search rings 1 â†’ 7 km', () => {
  it('one ring every 15 s, only new advocates each step, stops at 7 km', async () => {
    setSosRingsForTests([1, 2, 3, 4, 5, 6, 7]);
    const c = await person(app, 'client');
    const advs: Person[] = [];
    for (const km of [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5])
      advs.push(await responder(app, northKm(km)));
    const far = await responder(app, northKm(9));

    const id = await raiseActive(c);
    expect(await ring(id)).toBe(1);
    expect((await alerted(id)).map((r) => r.advocate_id)).toEqual([advs[0]!.id]);
    const view = (await call(app, c.token).get(`/v1/sos/${id}`)).body.incident;
    expect(view).toMatchObject({ currentRingKm: 1 });
    const startedAt = (
      await db
        .selectFrom('sos_incidents')
        .select('band_started_at')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).band_started_at!;
    expect(view.nextRingAt).toBe(
      new Date(startedAt.getTime() + SOS.ringStepSec * 1000).toISOString(),
    );

    // Not yet 15 s: nothing changes.
    await processLive(id);
    expect(await ring(id)).toBe(1);

    for (let r = 2; r <= 7; r++) {
      await nextStep(id);
      expect(await ring(id)).toBe(r);
      const rows = await alerted(id);
      expect(rows).toHaveLength(r);
      expect(rows.find((x) => x.advocate_id === advs[r - 1]!.id)?.band_km).toBe(r);
    }
    // Each advocate was alerted exactly once (never twice for one SOS).
    for (const a of advs) {
      expect(
        emits.filter((e) => e.event === 'sos:incoming' && e.rooms.includes(`user:${a.id}`)),
      ).toHaveLength(1);
    }
    expect(pushes.filter((m) => m.data.type === 'sos.incoming')).toHaveLength(advs.length);
    // At 7 km it stays; nextRingAt is null; 9 km never reached.
    await nextStep(id);
    expect(await ring(id)).toBe(7);
    expect((await call(app, c.token).get(`/v1/sos/${id}`)).body.incident.nextRingAt).toBeNull();
    expect((await alerted(id)).some((r) => r.advocate_id === far.id)).toBe(false);
  });

  it('stops widening once enough advocates accept; admin view has the ring fields', async () => {
    setSosRingsForTests([1, 2, 3, 4, 5, 6, 7]);
    const c = await person(app, 'client');
    const [a, b] = [await responder(app, northKm(0.4)), await responder(app, northKm(0.6))];
    const id = await raiseActive(c);
    for (const x of [a, b]) {
      expect((await call(app, x.token).post(`/v1/sos/${id}/accept`)).status).toBe(200);
    }
    await nextStep(id);
    expect(await ring(id)).toBe(1);
    const mod = await signedInAdmin(app, ['moderator']);
    const admin = await call(app, mod.accessToken).get(`/v1/admin/sos/${id}`);
    expect(admin.body).toMatchObject({ currentRingKm: 1, nextRingAt: null, hasMessage: false });
  });
});

// ---------------------------------------------------------------------------------------------
describe('SOS message', () => {
  it('alerted advocate reads it before accept; never alerted 404; not in push / socket alert; admin no content', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const other = await responder(app, northKm(30));
    const audio = await uploadAudio(c);
    const id = await raiseActive(c, { message: { text: TEXT, fileId: audio.id } });

    const raw = await db
      .selectFrom('sos_incidents')
      .select(['message_text_enc', 'message_audio_file_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(raw.message_text_enc).not.toContain('landlord'); // encrypted at rest
    expect(raw.message_audio_file_id).toBe(audio.id);

    const brief = await call(app, a.token).get(`/v1/sos/${id}/brief`);
    expect(brief.body).toMatchObject({ hasMessage: true, messageType: 'both' });
    expect(JSON.stringify(brief.body)).not.toContain('landlord');
    // Alerted, not answered yet, SOS live: the full message, so they can decide.
    const before = await call(app, a.token).get(`/v1/sos/${id}/message`);
    expect(before.status).toBe(200);
    expect(before.body.text).toBe(TEXT);
    expect((await call(app, other.token).get(`/v1/sos/${id}/message`)).status).toBe(404);
    // The push and the socket alert never carry it.
    expect(JSON.stringify(pushes)).not.toContain('landlord');
    expect(JSON.stringify(emits)).not.toContain('landlord');

    const acc = await call(app, a.token).post(`/v1/sos/${id}/accept`);
    expect(acc.status).toBe(200);
    expect(acc.body.message).toMatchObject({
      hasMessage: true,
      messageType: 'both',
      text: TEXT,
      audio: { mime: 'audio/mp4', durationSec: 20, url: expect.any(String) },
    });
    const got = await call(app, a.token).get(`/v1/sos/${id}/message`);
    expect(got.body.text).toBe(TEXT);
    expect((await call(app, c.token).get(`/v1/sos/${id}/message`)).body.text).toBe(TEXT);

    const mod = await signedInAdmin(app, ['moderator']);
    const admin = await call(app, mod.accessToken).get(`/v1/admin/sos/${id}`);
    expect(admin.body).toMatchObject({ hasMessage: true, messageType: 'both' });
    expect(JSON.stringify(admin.body)).not.toContain('landlord');
    const events = await db
      .selectFrom('sos_events')
      .select('data')
      .where('incident_id', '=', id)
      .execute();
    expect(JSON.stringify(events)).not.toContain('landlord');
    const audits = await db.selectFrom('audit_logs').select('meta').execute();
    expect(JSON.stringify(audits)).not.toContain('landlord');
  });

  it('replace keeps only the latest; responders get sos:message + a push without content', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const first = await uploadAudio(c);
    const id = await raiseActive(c);
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/message`, { fileId: first.id })).body,
    ).toMatchObject({ hasMessage: true, messageType: 'audio', text: null });
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    pushes.length = 0;
    emits.length = 0;

    const res = await call(app, c.token).post(`/v1/sos/${id}/message`, { text: 'Now at gate 2' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ messageType: 'text', text: 'Now at gate 2', audio: null });
    const old = await db
      .selectFrom('files')
      .select('deleted_at')
      .where('id', '=', first.id!)
      .executeTakeFirstOrThrow();
    expect(old.deleted_at).not.toBeNull(); // the replaced audio is dropped
    expect((await call(app, a.token).get(`/v1/sos/${id}/message`)).body.text).toBe('Now at gate 2');

    const ev = emits.filter((e) => e.event === 'sos:message');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.rooms).toEqual([`user:${a.id}`]);
    const push = pushes.filter((m) => m.data.type === 'sos.message');
    expect(push).toHaveLength(1);
    expect(push[0]!.title).toBe('New SOS message');
    expect(JSON.stringify(push)).not.toContain('gate 2');
  });

  it('rules: requester only, open SOS only, text 1â€“500, at least one field', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const id = await raiseActive(c);
    const post = (p: Person, b: object) => call(app, p.token).post(`/v1/sos/${id}/message`, b);
    expect((await post(c, {})).status).toBe(400);
    expect((await post(c, { text: '' })).status).toBe(400);
    expect((await post(c, { text: 'x'.repeat(501) })).status).toBe(400);
    expect((await post(a, { text: 'not mine' })).status).toBe(404);
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' }))
        .status,
    ).toBe(200);
    expect((await post(c, { text: 'too late' })).status).toBe(409);
  });

  it('audio: no time limit (long + no duration OK), 26 MB and wrong type refused; someone elseâ€™s file 404', async () => {
    const c = await person(app, 'client');
    expect((await uploadAudio(c, { durationSec: 3600 })).status).toBe(201);
    expect((await uploadAudio(c, { durationSec: undefined })).status).toBe(201);
    // Size is checked when the upload starts (the bytes are streamed + encrypted later).
    const init = (sizeBytes: number) =>
      call(app, c.token).post('/v1/files/uploads', {
        purpose: 'sos_audio',
        mime: 'audio/mp4',
        sizeBytes,
        sha256: 'a'.repeat(64),
      });
    expect((await init(25 * 1024 * 1024)).status).toBe(201);
    const big = await init(26 * 1024 * 1024);
    expect(big.status).toBe(400);
    expect(big.body.error.details.fields[0].path).toBe('sizeBytes');
    expect((await uploadAudio(c, { mime: 'audio/wav' })).status).toBe(400);
    // The higher general cap opens only sos_audio: the other audio/video purposes keep theirs.
    const adv = await person(app, 'advocate');
    const ask = (purpose: string, mime: string, durationSec: number) =>
      call(app, adv.token).post('/v1/files/uploads', {
        purpose,
        mime,
        sizeBytes: 1000,
        sha256: 'b'.repeat(64),
        durationSec,
      });
    for (const [purpose, mime, sec] of [
      ['chat_voice', 'audio/mp4', 601],
      ['note_voice', 'audio/mp4', 601],
      ['feed_video', 'video/mp4', 61],
      ['post_media', 'video/mp4', 3600],
    ] as const) {
      const r = await ask(purpose, mime, sec);
      expect(r.status, purpose).toBe(400);
      expect(r.body.error.details.fields[0].path, purpose).toBe('durationSec');
    }
    for (const mime of ['audio/aac', 'audio/ogg', 'audio/mpeg', 'audio/m4a']) {
      expect((await uploadAudio(c, { mime })).status).toBe(201);
    }
    const other = await person(app, 'client');
    const theirs = await uploadAudio(other);
    const id = await raiseActive(c);
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/message`, { fileId: theirs.id })).status,
    ).toBe(404);
  });

  it('account purge removes the message and the audio; never in the summary', async () => {
    const c = await person(app, 'client');
    const audio = await uploadAudio(c);
    const id = await raiseActive(c, { message: { text: TEXT, fileId: audio.id } });
    await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    await db
      .updateTable('users')
      .set({ deletion_requested_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', c.id)
      .execute();
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });
    expect(
      await db.selectFrom('sos_incidents').select('id').where('id', '=', id).execute(),
    ).toEqual([]);
    const file = await db
      .selectFrom('files')
      .select(['deleted_at'])
      .where('id', '=', audio.id!)
      .executeTakeFirst();
    expect(file === undefined || file.deleted_at !== null).toBe(true);
    const summaries = await db.selectFrom('sos_incident_summaries').selectAll().execute();
    expect(summaries).toHaveLength(1);
    expect(JSON.stringify(summaries)).not.toMatch(/landlord|message/);
  });
});

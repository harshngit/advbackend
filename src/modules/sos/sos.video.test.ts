import { createHash, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { sql } from 'kysely';
import { TokenVerifier } from 'livekit-server-sdk';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetState } from '../../../tests/helpers/db.js';
import {
  call,
  northKm,
  person,
  PUNE,
  responder,
  type Person,
} from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { roomNameFor } from '../../config/video.js';
import { db } from '../../db/kysely.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import {
  noneVideoProvider,
  resolveVideoProvider,
  setVideoProviderForTests,
} from '../../lib/providers/video.js';
import { createLivekitProvider, type LivekitRooms } from '../../lib/providers/video-livekit.js';
import pino from 'pino';
import { logger, REDACT_PATHS } from '../../lib/logger.js';
import { runSosTick } from './sos.alerting.js';
import { onSosEmit } from './sos.realtime.js';
import { expireUnjoinedCalls } from './sos.webhook.js';

/** 11v-1: LiveKit provider, tokens on answer, GET call, health, room close (SDK server mocked). */
const app = createApp();
const KEY = 'APItestkey11v';
const SECRET = 'test-secret-for-11v-at-least-32-chars-long';
const URL = 'wss://livekit.test';
const emits: { rooms: string[]; event: string; data: Record<string, unknown> }[] = [];

function fakeRooms() {
  return {
    listRooms: vi.fn(async () => []),
    createRoom: vi.fn(async () => ({})),
    deleteRoom: vi.fn(async () => undefined),
  } satisfies LivekitRooms;
}
let rooms = fakeRooms();
const useLivekit = () => {
  rooms = fakeRooms();
  setVideoProviderForTests(
    createLivekitProvider({ url: URL, apiKey: KEY, apiSecret: SECRET }, rooms),
  );
};
const verify = (token: string) => new TokenVerifier(KEY, SECRET).verify(token);

beforeAll(() => {
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'm' }) });
  onSosEmit((r, event, data) =>
    emits.push({ rooms: r, event, data: data as Record<string, unknown> }),
  );
});
afterAll(() => {
  setPushProviderForTests(null);
  setVideoProviderForTests(null);
});
beforeEach(async () => {
  await resetState();
  emits.length = 0;
  useLivekit();
});

const LOC = { lat: PUNE.lat, lng: PUNE.lng, accuracyM: 15 };
async function accepted() {
  const c = await person(app, 'client');
  const a = await responder(app, northKm(1));
  const b = await responder(app, northKm(1.5));
  const r = await call(app, c.token).post('/v1/sos', { category: 'A', location: LOC });
  const id = r.body.incident.id as string;
  await call(app, c.token).post(`/v1/sos/${id}/send-now`);
  expect((await call(app, a.token).post(`/v1/sos/${id}/accept`)).status).toBe(200);
  return { c, a, b, id };
}
async function startAnswer(c: Person, a: Person, id: string) {
  const start = await call(app, c.token).post(`/v1/sos/${id}/calls`, { calleeId: a.id });
  expect(start.status).toBe(201);
  const callId = start.body.callId as string;
  const ans = await call(app, a.token).post(`/v1/sos/${id}/calls/${callId}/answer`);
  expect(ans.status).toBe(200);
  return { start, ans, callId };
}

describe('11v-1 provider', () => {
  it('resolves none by default, none without keys or for unknown values, livekit with all keys', async () => {
    const base = { LIVEKIT_URL: URL, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET };
    expect((await resolveVideoProvider({ ...base, VIDEO_PROVIDER: undefined })).name).toBe('none');
    expect(
      (
        await resolveVideoProvider({
          ...base,
          VIDEO_PROVIDER: 'livekit',
          LIVEKIT_API_SECRET: undefined,
        })
      ).name,
    ).toBe('none');
    expect((await resolveVideoProvider({ ...base, VIDEO_PROVIDER: 'agora' })).name).toBe('none');
    expect((await resolveVideoProvider({ ...base, VIDEO_PROVIDER: 'LiveKit' })).name).toBe(
      'livekit',
    );
  });

  it('health: ListRooms ok → true, cached 30 s (one call); failure → false', async () => {
    const lk = createLivekitProvider({ url: URL, apiKey: KEY, apiSecret: SECRET }, rooms);
    expect(await Promise.all([lk.available(), lk.available(), lk.available()])).toEqual([
      true,
      true,
      true,
    ]);
    expect(await lk.available()).toBe(true);
    expect(rooms.listRooms).toHaveBeenCalledTimes(1);

    const down = fakeRooms();
    down.listRooms.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED'), { status: 503 }),
    );
    const lk2 = createLivekitProvider({ url: URL, apiKey: KEY, apiSecret: SECRET }, down);
    expect(await lk2.available()).toBe(false);
  });

  it('token: one user, one room, camera + mic only, no admin grants, 10 min', async () => {
    const lk = createLivekitProvider({ url: URL, apiKey: KEY, apiSecret: SECRET }, rooms);
    const j = (await lk.joinData({ room: 'sos_x_y', userId: 'u1', name: 'Asha' }))!;
    expect(j).toMatchObject({ url: URL, room: 'sos_x_y' });
    const claims = await verify(j.token);
    expect(claims.sub).toBe('u1');
    expect(claims.name).toBe('Asha');
    expect(claims.exp! - claims.nbf!).toBe(600);
    expect(claims.video).toMatchObject({
      roomJoin: true,
      room: 'sos_x_y',
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      roomCreate: false,
      roomAdmin: false,
      roomList: false,
      roomRecord: false,
    });
    expect(claims.video!.canPublishSources).toEqual(['camera', 'microphone']);
  });

  it('closeRoom: not found is fine, other errors throw', async () => {
    const lk = createLivekitProvider({ url: URL, apiKey: KEY, apiSecret: SECRET }, rooms);
    rooms.deleteRoom.mockRejectedValueOnce(
      Object.assign(new Error('room not found'), { status: 404 }),
    );
    await expect(lk.closeRoom('r')).resolves.toBeUndefined();
    rooms.deleteRoom.mockRejectedValueOnce(new Error('boom'));
    await expect(lk.closeRoom('r')).rejects.toThrow();
  });
});

describe('11v-1 call flow', () => {
  it('start: no token; answer: callee token in response, caller token only via own socket', async () => {
    const { c, a, id } = await accepted();
    const { start, ans, callId } = await startAnswer(c, a, id);
    const room = roomNameFor(id, callId);
    expect(start.body).toMatchObject({
      provider: 'livekit',
      videoAvailable: true,
      providerData: null,
    });
    const row = await db
      .selectFrom('sos_calls')
      .select('room_name')
      .where('id', '=', callId)
      .executeTakeFirstOrThrow();
    expect(row.room_name).toBe(room);
    expect(emits.find((e) => e.event === 'sos:call:ringing')!.data.videoAvailable).toBe(true);

    expect(rooms.createRoom).toHaveBeenCalledWith({
      name: room,
      maxParticipants: 2,
      emptyTimeout: 120,
    });
    expect(ans.body).toMatchObject({ status: 'active', videoAvailable: true });
    expect(ans.body.providerData).toMatchObject({ url: URL, room });
    expect((await verify(ans.body.providerData.token)).sub).toBe(a.id);

    const answered = emits.filter((e) => e.event === 'sos:call:answered');
    expect(answered).toHaveLength(1);
    expect(answered[0]!.rooms).toEqual([`user:${c.id}`]);
    expect(answered[0]!.data).toMatchObject({ callId, incidentId: id, videoAvailable: true });
    const callerData = answered[0]!.data.providerData as { token: string; room: string };
    expect(callerData.room).toBe(room);
    expect((await verify(callerData.token)).sub).toBe(c.id);
    // no token in any incident view
    const view = await call(app, c.token).get(`/v1/sos/${id}`);
    expect(JSON.stringify(view.body)).not.toContain(callerData.token.slice(0, 20));
  });

  it('GET call: fresh token while active for caller / callee; others 404; ended → null; 401 / 400', async () => {
    const { c, a, b, id } = await accepted();
    await call(app, b.token).post(`/v1/sos/${id}/accept`);
    const { callId } = await startAnswer(c, a, id);
    const mine = await call(app, c.token).get(`/v1/sos/${id}/calls/${callId}`);
    expect(mine.status).toBe(200);
    expect(mine.body.status).toBe('active');
    expect((await verify(mine.body.providerData.token)).sub).toBe(c.id);
    const theirs = await call(app, a.token).get(`/v1/sos/${id}/calls/${callId}`);
    expect((await verify(theirs.body.providerData.token)).sub).toBe(a.id);

    // a second responder of the same SOS, an outsider → 404
    expect((await call(app, b.token).get(`/v1/sos/${id}/calls/${callId}`)).status).toBe(404);
    const other = await person(app, 'client');
    expect((await call(app, other.token).get(`/v1/sos/${id}/calls/${callId}`)).status).toBe(404);
    expect((await request(app).get(`/v1/sos/${id}/calls/${callId}`)).status).toBe(401);
    expect((await call(app, c.token).get(`/v1/sos/${id}/calls/nope`)).status).toBe(400);

    await call(app, c.token).post(`/v1/sos/${id}/calls/${callId}/end`);
    const after = await call(app, a.token).get(`/v1/sos/${id}/calls/${callId}`);
    expect(after.body).toMatchObject({ status: 'ended', providerData: null });
    expect(after.body.durationSec).toEqual(expect.any(Number));
  });

  it('end closes the room, sets durationSec + room_closed_at; a close failure never fails the request', async () => {
    const { c, a, id } = await accepted();
    const { callId } = await startAnswer(c, a, id);
    const end = await call(app, a.token).post(`/v1/sos/${id}/calls/${callId}/end`);
    expect(end.status).toBe(200);
    expect(rooms.deleteRoom).toHaveBeenCalledWith(roomNameFor(id, callId));
    const ended = emits.find((e) => e.event === 'sos:call:ended')!;
    expect(ended.data).toMatchObject({
      callId,
      reason: 'hung_up',
      durationSec: expect.any(Number),
    });
    const row = await db
      .selectFrom('sos_calls')
      .select(['room_closed_at', 'duration_sec'])
      .where('id', '=', callId)
      .executeTakeFirstOrThrow();
    expect(row.room_closed_at).not.toBeNull();
    expect(row.duration_sec).toBeGreaterThanOrEqual(0);

    // second call, deleteRoom fails → still 200, room_closed_at stays null
    const s2 = await startAnswer(c, a, id);
    rooms.deleteRoom.mockRejectedValueOnce(new Error('boom'));
    expect((await call(app, c.token).post(`/v1/sos/${id}/calls/${s2.callId}/end`)).status).toBe(
      200,
    );
    const row2 = await db
      .selectFrom('sos_calls')
      .select('room_closed_at')
      .where('id', '=', s2.callId)
      .executeTakeFirstOrThrow();
    expect(row2.room_closed_at).toBeNull();
  });

  it('incident end and withdraw close the rooms; a declined / ringing call never opens one', async () => {
    const { c, a, id } = await accepted();
    const s1 = await startAnswer(c, a, id);
    expect((await call(app, a.token).post(`/v1/sos/${id}/withdraw`, {})).status).toBeLessThan(300);
    expect(rooms.deleteRoom).toHaveBeenCalledWith(roomNameFor(id, s1.callId));

    const x = await accepted();
    const s2 = await startAnswer(x.c, x.a, x.id);
    const ringing = await call(app, x.c.token).post(`/v1/sos/${x.id}/calls`, {});
    expect(ringing.status).toBe(409); // same pair already in a call
    expect(
      (await call(app, x.c.token).post(`/v1/sos/${x.id}/resolve`, { resolution: 'marked_safe' }))
        .status,
    ).toBe(200);
    expect(rooms.deleteRoom).toHaveBeenCalledWith(roomNameFor(x.id, s2.callId));

    const y = await accepted();
    const s3 = await call(app, y.c.token).post(`/v1/sos/${y.id}/calls`, {});
    rooms.createRoom.mockClear();
    await call(app, y.a.token).post(`/v1/sos/${y.id}/calls/${s3.body.callId}/decline`);
    expect(rooms.createRoom).not.toHaveBeenCalled();
  });

  it('LiveKit down at answer → call active, providerData null, videoAvailable false (both sides)', async () => {
    const { c, a, id } = await accepted();
    rooms.createRoom.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
    const { ans } = await startAnswer(c, a, id);
    expect(ans.body).toMatchObject({ status: 'active', providerData: null, videoAvailable: false });
    const answered = emits.find((e) => e.event === 'sos:call:answered')!;
    expect(answered.data).toMatchObject({ videoAvailable: false, providerData: null });
  });

  it('provider none: everything as before (no rooms, no tokens)', async () => {
    setVideoProviderForTests(noneVideoProvider);
    const { c, a, id } = await accepted();
    const { start, ans, callId } = await startAnswer(c, a, id);
    expect(start.body).toMatchObject({
      provider: 'none',
      videoAvailable: false,
      providerData: null,
    });
    expect(ans.body).toMatchObject({ videoAvailable: false, providerData: null });
    expect(
      (await call(app, c.token).get(`/v1/sos/${id}/calls/${callId}`)).body.providerData,
    ).toBeNull();
    expect(rooms.createRoom).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
describe('11v-2 webhook + media state', () => {
  let n = 0;
  async function signed(body: Record<string, unknown>, secret = SECRET) {
    const raw = JSON.stringify({ id: `EV_${Date.now()}_${n++}`, createdAt: '1766390400', ...body });
    const { AccessToken } = await import('livekit-server-sdk');
    const at = new AccessToken(KEY, secret);
    at.sha256 = createHash('sha256').update(raw).digest('base64');
    return { raw, auth: await at.toJwt() };
  }
  const post = (raw: string, auth?: string) => {
    const r = request(app)
      .post('/v1/webhooks/livekit')
      .set('Content-Type', 'application/webhook+json');
    return (auth ? r.set('Authorization', auth) : r).send(raw);
  };
  const ev = (event: string, room: string, identity?: string) => ({
    event,
    room: { name: room },
    ...(identity && { participant: { identity } }),
  });
  const row = (id: string) =>
    db.selectFrom('sos_calls').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  it('signature required: missing / wrong secret / body changed → 401, nothing changed', async () => {
    const { c, a, id } = await accepted();
    const { callId } = await startAnswer(c, a, id);
    const room = roomNameFor(id, callId);
    const ok = await signed(ev('participant_joined', room, c.id));
    const missing = await post(ok.raw);
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    const wrong = await signed(
      ev('participant_joined', room, c.id),
      'another-secret-that-is-long-enough-123',
    );
    expect((await post(wrong.raw, wrong.auth)).status).toBe(401);
    expect((await post(ok.raw.replace(c.id, a.id), ok.auth)).status).toBe(401);
    expect((await row(callId)).caller_joined_at).toBeNull();
    // provider none → every webhook refused
    setVideoProviderForTests(noneVideoProvider);
    expect((await post(ok.raw, ok.auth)).status).toBe(401);
  });

  it('joined by both → media_started_at + sos:call:media connected; replay ignored; outsider ignored', async () => {
    const { c, a, b, id } = await accepted();
    const { callId } = await startAnswer(c, a, id);
    const room = roomNameFor(id, callId);
    const outsider = await signed(ev('participant_joined', room, b.id));
    expect((await post(outsider.raw, outsider.auth)).status).toBe(200);
    const j1 = await signed(ev('participant_joined', room, c.id));
    expect((await post(j1.raw, j1.auth)).status).toBe(200);
    expect((await row(callId)).media_started_at).toBeNull();
    const j2 = await signed(ev('participant_joined', room, a.id));
    expect((await post(j2.raw, j2.auth)).status).toBe(200);
    expect((await post(j2.raw, j2.auth)).status).toBe(200); // replay
    const r = await row(callId);
    expect(r.caller_joined_at).not.toBeNull();
    expect(r.callee_joined_at).not.toBeNull();
    expect(r.media_started_at).not.toBeNull();
    const media = emits.filter((e) => e.event === 'sos:call:media');
    expect(media).toHaveLength(1);
    expect(media[0]!.data).toEqual({ callId, incidentId: id, state: 'connected' });
    expect(media[0]!.rooms.sort()).toEqual([`user:${a.id}`, `user:${c.id}`].sort());
    const tl = await call(app, c.token).get(`/v1/sos/${id}/report`);
    expect(JSON.stringify(tl.body)).toContain('Video connected');

    // left → peer_left to the other only, call stays active
    const left = await signed(ev('participant_left', room, a.id));
    await post(left.raw, left.auth);
    const pl = emits.filter((e) => e.event === 'sos:call:media' && e.data.state === 'peer_left');
    expect(pl).toHaveLength(1);
    expect(pl[0]!.rooms).toEqual([`user:${c.id}`]);
    expect((await row(callId)).status).toBe('active');

    // room_finished → ended media_ended with durationSec, room_closed_at
    const fin = await signed(ev('room_finished', room));
    expect((await post(fin.raw, fin.auth)).status).toBe(200);
    const done = await row(callId);
    expect(done).toMatchObject({ status: 'ended', end_reason: 'media_ended' });
    expect(done.room_closed_at).not.toBeNull();
    expect(emits.find((e) => e.event === 'sos:call:ended')!.data).toMatchObject({
      reason: 'media_ended',
      durationSec: expect.any(Number),
    });
  });

  it('unknown room → 200 no-op', async () => {
    const x = await signed(ev('room_finished', 'other_room'));
    expect((await post(x.raw, x.auth)).status).toBe(200);
    const y = await signed(ev('room_finished', `sos_${randomUUID()}_${randomUUID()}`));
    expect((await post(y.raw, y.auth)).status).toBe(200);
  });

  it('join timeout: answered, not both joined in 60 s → join_failed + room closed (livekit only)', async () => {
    const { c, a, id } = await accepted();
    const { callId } = await startAnswer(c, a, id);
    expect(await expireUnjoinedCalls()).toBe(0);
    await db
      .updateTable('sos_calls')
      .set({ answered_at: sql<Date>`now() - interval '61 seconds'` })
      .where('id', '=', callId)
      .execute();
    setVideoProviderForTests(noneVideoProvider);
    expect(await expireUnjoinedCalls()).toBe(0);
    useLivekit();
    expect((await runSosTick()).joinFailed).toBe(1);
    expect(await row(callId)).toMatchObject({ status: 'ended', end_reason: 'join_failed' });
    expect(rooms.deleteRoom).toHaveBeenCalledWith(roomNameFor(id, callId));
    expect(emits.find((e) => e.event === 'sos:call:ended')!.data).toMatchObject({
      reason: 'join_failed',
    });
  });

  it('logs never carry tokens, the API secret or the webhook Authorization value', async () => {
    const lines: string[] = [];
    const spies = (['info', 'warn', 'error', 'debug'] as const).map((lvl) =>
      vi.spyOn(logger, lvl).mockImplementation(((...args: unknown[]) => {
        // HTTP request logs carry req/res objects; pino's redaction handles those (checked below).
        const first = args[0] as { req?: unknown; res?: unknown } | undefined;
        if (!first || typeof first !== 'object' || !('req' in first || 'res' in first)) {
          lines.push(inspect(args, { depth: 8 }));
        }
      }) as never),
    );
    const { c, a, id } = await accepted();
    const { ans, callId } = await startAnswer(c, a, id);
    rooms.deleteRoom.mockRejectedValueOnce(new Error('boom'));
    const w = await signed(ev('participant_joined', roomNameFor(id, callId), c.id));
    await post(w.raw, w.auth);
    await post(w.raw, 'Bearer bad');
    await call(app, c.token).post(`/v1/sos/${id}/calls/${callId}/end`);
    spies.forEach((s) => s.mockRestore());
    const all = lines.join('\n');
    expect(all).not.toContain(ans.body.providerData.token);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(w.auth);

    // pino redaction with the real paths: request Authorization header and providerData.token
    const out: string[] = [];
    const p = pino(
      { redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
      { write: (l: string) => out.push(l) },
    );
    p.info({ req: { headers: { authorization: w.auth } } }, 'request');
    p.info({ call: { providerData: ans.body.providerData } }, 'x');
    p.info({ providerData: ans.body.providerData }, 'y');
    expect(out.join('')).not.toContain(w.auth);
    expect(out.join('')).not.toContain(ans.body.providerData.token);
  });
});

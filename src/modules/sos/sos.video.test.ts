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
import { onSosEmit } from './sos.realtime.js';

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

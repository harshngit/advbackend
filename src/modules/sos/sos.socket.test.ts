import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetState } from '../../../tests/helpers/db.js';
import { call, northKm, person, PUNE, responder } from '../../../tests/helpers/people.js';
import { stopRealtime } from '../../../tests/helpers/realtime.js';
import { createApp } from '../../app.js';
import type { PushMessage } from '../../lib/providers/types.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { setRealtimeServer } from '../../realtime/publish.js';
import { attachRealtime, REALTIME_PATH, type RealtimeHandle } from '../../realtime/server.js';

const app = createApp();
let server: http.Server;
let rt: RealtimeHandle;
let url: string;
const sockets: ClientSocket[] = [];
const pushes: PushMessage[] = [];

beforeAll(async () => {
  setPushProviderForTests({
    name: 'log',
    send: async (m) => {
      pushes.push(m);
      return { ok: true, messageId: 'x' };
    },
  });
  server = http.createServer(app);
  rt = attachRealtime(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await stopRealtime(rt, server, sockets);
  setPushProviderForTests(null);
});
beforeEach(async () => {
  await resetState();
  pushes.length = 0;
  setRealtimeServer(rt.io);
});
afterEach(() => {
  for (const s of sockets.splice(0)) s.disconnect();
});

async function socket(token: string): Promise<ClientSocket> {
  const s = connect(url, {
    path: REALTIME_PATH,
    transports: ['websocket'],
    auth: { token },
    reconnection: false,
    forceNew: true,
  });
  sockets.push(s);
  await new Promise<void>((resolve, reject) => {
    s.once('connect', () => resolve());
    s.once('connect_error', reject);
  });
  return s;
}
const send = (s: ClientSocket, payload: unknown) =>
  s.timeout(3000).emitWithAck('sos:location', payload) as Promise<{ ok: boolean; code?: string }>;
const next = (s: ClientSocket, event: string) =>
  new Promise<Record<string, unknown>>((resolve) => s.once(event, resolve));

async function scene() {
  const c = await person(app, 'client');
  const a = await responder(app, northKm(1));
  const b = await responder(app, northKm(1.5));
  const created = await call(app, c.token).post('/v1/sos', {
    category: 'A',
    location: { ...PUNE, accuracyM: 10 },
  });
  const id = created.body.incident.id as string;
  await call(app, c.token).post(`/v1/sos/${id}/send-now`);
  await call(app, a.token).post(`/v1/sos/${id}/accept`);
  return { c, a, b, id };
}

describe('sos:location over the socket', () => {
  it('requester: ack ok; a second one within 2 s is RATE_LIMITED; bad payload VALIDATION_FAILED', async () => {
    const { c, id } = await scene();
    const s = await socket(c.token);
    expect(await send(s, { incidentId: id, lat: 18.521, lng: 73.861, accuracyM: 9 })).toEqual({
      ok: true,
    });
    expect(await send(s, { incidentId: id, lat: 18.522, lng: 73.861 })).toEqual({
      ok: false,
      code: 'RATE_LIMITED',
    });
    const s2 = await socket(c.token);
    expect(await send(s2, { incidentId: id, lat: 999 })).toEqual({
      ok: false,
      code: 'VALIDATION_FAILED',
    });
    const view = await call(app, c.token).get(`/v1/sos/${id}`);
    expect(view.body.incident.lastLocation).toMatchObject({ lat: 18.521 });
  });

  it('a not-accepted responder → NOT_FOUND', async () => {
    const { b, id } = await scene();
    const s = await socket(b.token);
    expect(await send(s, { incidentId: id, lat: 18.53, lng: 73.86 })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
  });

  it("an accepted responder's location reaches the requester only", async () => {
    const { c, a, b, id } = await scene();
    const sc = await socket(c.token);
    const sb = await socket(b.token);
    let leaked = false;
    sb.on('sos:location', () => (leaked = true));
    const sa = await socket(a.token);
    const got = next(sc, 'sos:location');
    expect(await send(sa, { incidentId: id, lat: 18.525, lng: 73.86 })).toEqual({ ok: true });
    expect(await got).toMatchObject({
      incidentId: id,
      from: 'responder',
      userId: a.id,
      lat: 18.525,
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(leaked).toBe(false);
  });

  it('online callee gets sos:call:ringing on the socket and no push', async () => {
    const { c, a, id } = await scene();
    const sa = await socket(a.token);
    const ring = next(sa, 'sos:call:ringing');
    const start = await call(app, c.token).post(`/v1/sos/${id}/calls`, {});
    expect((await ring).callId).toBe(start.body.callId);
    await new Promise((r) => setTimeout(r, 200));
    expect(pushes.some((p) => p.data.type === 'sos.call')).toBe(false);
  });
});

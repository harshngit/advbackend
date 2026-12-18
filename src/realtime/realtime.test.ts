import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../tests/helpers/admin.js';
import { signUpWithGoogle } from '../../tests/helpers/auth.js';
import { resetState } from '../../tests/helpers/db.js';
import { stopRealtime } from '../../tests/helpers/realtime.js';
import { createApp } from '../app.js';
import { db } from '../db/kysely.js';
import { signAccessToken, verifyAccessToken } from '../lib/jwt.js';
import { setPushProviderForTests } from '../lib/providers/index.js';
import { refreshAuthState } from '../modules/auth/auth.cache.js';
import { verificationNotifier } from '../modules/enrolment/enrolment.notify.js';
import { deliverAdminEvent } from '../modules/notifications/admin-notify.js';
import { notify } from '../modules/notifications/notify.js';
import { endSessions, publish, setRealtimeServer } from './publish.js';
import { attachRealtime, REALTIME_PATH, type RealtimeHandle } from './server.js';

const app = createApp();

interface Instance {
  server: http.Server;
  rt: RealtimeHandle;
  url: string;
}
async function startInstance(): Promise<Instance> {
  const server = http.createServer(app);
  const rt = attachRealtime(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return { server, rt, url: `http://127.0.0.1:${port}` };
}
async function stopInstance(i: Instance) {
  await stopRealtime(i.rt, i.server);
}

let main: Instance;
const clients: ClientSocket[] = [];

beforeAll(async () => {
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) });
  main = await startInstance();
});
afterAll(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  await stopInstance(main);
  setPushProviderForTests(null);
});
beforeEach(async () => {
  await resetState();
  setRealtimeServer(main.rt.io);
});
afterEach(() => {
  for (const c of clients.splice(0)) c.disconnect();
});

function client(token: string | undefined, url = main.url): ClientSocket {
  const c = connect(url, {
    path: REALTIME_PATH,
    transports: ['websocket'],
    auth: token === undefined ? {} : { token },
    reconnection: false,
    forceNew: true,
  });
  clients.push(c);
  return c;
}

function connected(c: ClientSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    c.once('connect', () => resolve());
    c.once('connect_error', (e) => reject(e));
  });
}
function refused(c: ClientSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    c.once('connect', () => reject(new Error('connected')));
    c.once('connect_error', (e) =>
      resolve((e as Error & { data?: { code: string } }).data?.code ?? 'none'),
    );
  });
}
function next<T = unknown>(c: ClientSocket, event: string, ms = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no ${event} within ${ms} ms`)), ms);
    c.once(event, (data: T) => {
      clearTimeout(t);
      resolve(data);
    });
  });
}
function nothing(c: ClientSocket, event: string, ms = 400): Promise<void> {
  return new Promise((resolve, reject) => {
    const handler = () => reject(new Error(`unexpected ${event}`));
    c.once(event, handler);
    setTimeout(() => {
      c.off(event, handler);
      resolve();
    }, ms);
  });
}
const disconnected = (c: ClientSocket) =>
  new Promise<string>((resolve) => c.once('disconnect', (reason) => resolve(reason)));
const settle = () => new Promise((r) => setTimeout(r, 150));

async function appUser(role: 'advocate' | 'client' = 'advocate') {
  const r = await signUpWithGoogle(app, { role });
  return {
    id: r.user.id as string,
    token: r.accessToken as string,
    refresh: r.refreshToken as string,
  };
}

describe('connect + auth', () => {
  it('valid token → connected and in user:<id>; publish reaches only that user', async () => {
    const a = await appUser();
    const b = await appUser('client');
    const ca = client(a.token);
    const cb = client(b.token);
    await Promise.all([connected(ca), connected(cb)]);
    await settle();
    const got = next(ca, 'ping:test');
    const not = nothing(cb, 'ping:test');
    publish(`user:${a.id}`, 'ping:test', { ok: 1 });
    expect(await got).toEqual({ ok: 1 });
    await not;
  });

  it('no token / bad token → UNAUTHENTICATED; expired → TOKEN_EXPIRED; suspended → ACCOUNT_SUSPENDED', async () => {
    expect(await refused(client(undefined))).toBe('UNAUTHENTICATED');
    expect(await refused(client('not-a-jwt'))).toBe('UNAUTHENTICATED');
    const a = await appUser();
    const claims = await verifyAccessToken(a.token);
    const expired = await signAccessToken(claims, { expiresInSec: -120 });
    expect(await refused(client(expired))).toBe('TOKEN_EXPIRED');
    await db.updateTable('users').set({ status: 'suspended' }).where('id', '=', a.id).execute();
    await refreshAuthState(a.id);
    expect(await refused(client(a.token))).toBe('ACCOUNT_SUSPENDED');
  });

  it('a signed-out session is refused; logout while connected → session:ended + disconnect', async () => {
    const a = await appUser();
    const c = client(a.token);
    await connected(c);
    await settle();
    const ended = next<{ code: string }>(c, 'session:ended');
    const gone = disconnected(c);
    const out = await request(app).post('/v1/auth/logout').send({ refreshToken: a.refresh });
    expect(out.status).toBe(204);
    expect(await ended).toEqual({ code: 'SESSION_ENDED' });
    expect(await gone).toBe('io server disconnect');
    expect(await refused(client(a.token))).toBe('UNAUTHENTICATED');
  });

  it('token expiry while connected → session:expired + disconnect', async () => {
    const a = await appUser();
    const claims = await verifyAccessToken(a.token);
    const short = await signAccessToken(claims, { expiresInSec: 2 });
    const c = client(short);
    await connected(c);
    const gone = disconnected(c);
    expect(await next(c, 'session:expired', 4000)).toEqual({ code: 'TOKEN_EXPIRED' });
    expect(await gone).toBe('io server disconnect');
  });

  it('max 5 sockets per user: the oldest is disconnected', async () => {
    const a = await appUser();
    const first = client(a.token);
    await connected(first);
    await settle();
    const ended = next<{ code: string }>(first, 'session:ended');
    for (let i = 0; i < 5; i += 1) {
      await connected(client(a.token));
      await settle();
    }
    expect(await ended).toEqual({ code: 'TOO_MANY_CONNECTIONS' });
  });
});

describe('events', () => {
  it('notify() → notification:new to the online user; the row is stored either way', async () => {
    const a = await appUser();
    const c = client(a.token);
    await connected(c);
    await settle();
    const got = next<{ type: string; notificationId: string; deepLink: string }>(
      c,
      'notification:new',
    );
    const [r] = await notify('advocate.reinstated', { recipients: [a.id] });
    expect(await got).toMatchObject({
      type: 'advocate.reinstated',
      notificationId: r!.notificationId,
      deepLink: 'advo360://home',
    });
    const offline = await appUser('client');
    await notify('account.restored', { recipients: [offline.id] });
    const rows = await db
      .selectFrom('notifications')
      .select('id')
      .where('user_id', '=', offline.id)
      .execute();
    expect(rows).toHaveLength(1);
  });

  it('verification decision → me:changed', async () => {
    const a = await appUser();
    const c = client(a.token);
    await connected(c);
    await settle();
    const got = next(c, 'me:changed');
    verificationNotifier.notify('verification.approved', a.id, { submissionId: randomUUID() });
    expect(await got).toEqual({ fields: ['advocateStatus'] });
  });

  it('chat:join member → ok; non-member → NOT_FOUND; sos:join non-participant → NOT_FOUND', async () => {
    const a = await appUser();
    const b = await appUser();
    const thread = await db
      .insertInto('chat_threads')
      .values({ kind: 'group', title: 't' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('chat_members').values({ thread_id: thread.id, user_id: a.id }).execute();
    const ca = client(a.token);
    const cb = client(b.token);
    await Promise.all([connected(ca), connected(cb)]);
    expect(await ca.emitWithAck('chat:join', { threadId: thread.id })).toEqual({ ok: true });
    expect(await cb.emitWithAck('chat:join', { threadId: thread.id })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(await cb.emitWithAck('chat:join', { threadId: 'x' })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(await ca.emitWithAck('sos:join', { incidentId: randomUUID() })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });

    const got = next(ca, 'chat:test');
    const not = nothing(cb, 'chat:test');
    publish(`chat:${thread.id}`, 'chat:test', { n: 1 });
    expect(await got).toEqual({ n: 1 });
    await not;
  });
});

describe('admin sockets', () => {
  it('admin token → admin:<id> only; admin:notification:new to that admin, not another', async () => {
    const verifier = await signedInAdmin(app, ['verifier']);
    const moderator = await signedInAdmin(app, ['moderator']);
    const cv = client(verifier.accessToken);
    const cm = client(moderator.accessToken);
    await Promise.all([connected(cv), connected(cm)]);
    await settle();
    const got = next<{ type: string; data: unknown }>(cv, 'admin:notification:new');
    const not = nothing(cm, 'admin:notification:new');
    const sid = randomUUID();
    await deliverAdminEvent('verification.submitted', {
      data: { submissionId: sid },
      context: { advocateName: 'A' },
    });
    expect(await got).toMatchObject({
      type: 'verification.submitted',
      data: { submissionId: sid },
    });
    await not;
    // admins can't join app rooms (no handler → no ack)
    await expect(
      cv.timeout(300).emitWithAck('chat:join', { threadId: randomUUID() }),
    ).rejects.toThrow();
  });
});

describe('scale + safety', () => {
  it('two instances with the Redis adapter: publish on A reaches a client on B', async () => {
    const other = await startInstance();
    try {
      const a = await appUser();
      const c = client(a.token, other.url);
      await connected(c);
      await new Promise((r) => setTimeout(r, 300));
      const got = next(c, 'cross:test', 4000);
      main.rt.io.to(`user:${a.id}`).emit('cross:test', { from: 'A' });
      expect(await got).toEqual({ from: 'A' });
    } finally {
      await stopInstance(other);
      setRealtimeServer(main.rt.io);
    }
  });

  it('publish / endSessions never throw without a gateway', () => {
    setRealtimeServer(null);
    expect(() => publish('user:x', 'e', {})).not.toThrow();
    expect(() => endSessions(['x'])).not.toThrow();
  });

  it('/health shows realtime enabled + connections', async () => {
    const a = await appUser();
    await connected(client(a.token));
    const res = await request(app).get('/health');
    expect(res.body.realtime.enabled).toBe(true);
    expect(res.body.realtime.connections).toBeGreaterThanOrEqual(1);
  });
});

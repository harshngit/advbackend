import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { setRealtimeServer } from '../../realtime/publish.js';
import { attachRealtime, REALTIME_PATH, type RealtimeHandle } from '../../realtime/server.js';

const app = createApp();
let server: http.Server;
let rt: RealtimeHandle;
let url: string;
const sockets: ClientSocket[] = [];

beforeAll(async () => {
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) });
  server = http.createServer(app);
  rt = attachRealtime(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await pause(300); // the sockets' room changes reach Redis before its connections close
  await rt.close();
  await new Promise<void>((r) => server.close(() => r()));
  setPushProviderForTests(null);
});
beforeEach(async () => {
  await resetState();
  setRealtimeServer(rt.io);
});
afterEach(() => {
  for (const s of sockets.splice(0)) s.disconnect();
});

async function socket(p: Person): Promise<ClientSocket> {
  const s = connect(url, {
    path: REALTIME_PATH,
    transports: ['websocket'],
    auth: { token: p.token },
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
type Reply = { ok: boolean; code?: string; id?: string };
const emit = (s: ClientSocket, event: string, payload: unknown) =>
  s.timeout(3000).emitWithAck(event, payload) as Promise<Reply>;
const next = (s: ClientSocket, event: string) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no ${event}`)), 3000);
    s.once(event, (d: Record<string, unknown>) => {
      clearTimeout(t);
      resolve(d);
    });
  });
const pause = (ms = 200) => new Promise((r) => setTimeout(r, ms));

async function scene() {
  const a = await responder(app, null, { name: 'A', available: false });
  const b = await responder(app, null, { name: 'B', available: false });
  const r = await call(app, a.token).post('/v1/chats', { memberIds: [b.id] });
  return { a, b, threadId: r.body.id as string };
}
const text = (threadId: string, clientMsgId: string, body = 'Hi') => ({
  threadId,
  kind: 'text',
  body,
  clientMsgId,
});
const chatPushes = (p: Person) =>
  db
    .selectFrom('notifications')
    .select('id')
    .where('user_id', '=', p.id)
    .where('type', '=', 'chat.message')
    .execute();

describe('chat over the socket', () => {
  it('chat:send reaches the other member without joining; a retry is not sent twice', async () => {
    const { a, b, threadId } = await scene();
    const [sa, sb] = [await socket(a), await socket(b)];
    let count = 0;
    sb.on('chat:message', () => (count += 1));
    const got = next(sb, 'chat:message');
    const r1 = await emit(sa, 'chat:send', text(threadId, 'one', 'Hello B'));
    expect(r1.ok).toBe(true);
    expect(await got).toMatchObject({
      id: r1.id,
      threadId,
      body: 'Hello B',
      senderId: a.id,
      clientMsgId: null,
      readBy: null,
    });
    const r2 = await emit(sa, 'chat:send', text(threadId, 'one', 'Hello B'));
    expect(r2.id).toBe(r1.id);
    await pause();
    expect(count).toBe(1);
  });

  it('errors come back as codes; nobody outside gets anything', async () => {
    const { a, b, threadId } = await scene();
    const outsider = await person(app, 'client');
    const [sa, so] = [await socket(a), await socket(outsider)];
    let leaked = false;
    so.onAny(() => (leaked = true));
    expect(await emit(so, 'chat:send', text(threadId, 'x'))).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(await emit(so, 'chat:join', { threadId })).toMatchObject({ ok: false });
    expect(await emit(sa, 'chat:send', { threadId, kind: 'text' })).toEqual({
      ok: false,
      code: 'VALIDATION_FAILED',
    });
    expect(await emit(sa, 'chat:send', null)).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await emit(sa, 'chat:send', text(threadId, 'ok'))).ok).toBe(true);
    await db.insertInto('blocks').values({ blocker_id: b.id, blocked_id: a.id }).execute();
    expect(await emit(sa, 'chat:send', text(threadId, 'no'))).toEqual({
      ok: false,
      code: 'CHAT_READ_ONLY',
    });
    await pause();
    expect(leaked).toBe(false);
  });

  it('chat:read reaches the sender', async () => {
    const { a, b, threadId } = await scene();
    const [sa, sb] = [await socket(a), await socket(b)];
    expect(await emit(sa, 'chat:join', { threadId })).toMatchObject({ ok: true });
    const m = await emit(sa, 'chat:send', text(threadId, 'r'));
    const got = next(sa, 'chat:read');
    expect(await emit(sb, 'chat:read', { threadId, upToMessageId: m.id })).toEqual({ ok: true });
    expect(await got).toEqual({ threadId, userId: b.id, upToMessageId: m.id });
  });

  it('typing is relayed to the others in the chat, throttled, and not in a read-only chat', async () => {
    const { a, b, threadId } = await scene();
    const [sa, sb] = [await socket(a), await socket(b)];
    const seen: unknown[] = [];
    sb.on('chat:typing', (d) => seen.push(d));
    sa.emit('chat:typing', { threadId, typing: true }); // not joined yet
    await pause();
    expect(seen).toEqual([]);
    await emit(sa, 'chat:join', { threadId });
    await emit(sb, 'chat:join', { threadId });
    sa.emit('chat:typing', { threadId, typing: true });
    sa.emit('chat:typing', { threadId, typing: true });
    await pause(400);
    expect(seen).toEqual([{ threadId, userId: a.id, typing: true }]);
    sa.emit('chat:typing', { threadId, typing: false });
    await pause(400);
    expect(seen).toHaveLength(2);
    await db.insertInto('blocks').values({ blocker_id: b.id, blocked_id: a.id }).execute();
    sa.emit('chat:typing', { threadId, typing: true });
    await pause(400);
    expect(seen).toHaveLength(2);
  });

  it('no push for someone who has the chat open; a push when they only are online', async () => {
    const { a, b, threadId } = await scene();
    const sb = await socket(b);
    await emit(sb, 'chat:join', { threadId });
    await call(app, a.token).post(`/v1/chats/${threadId}/messages`, {
      kind: 'text',
      body: 'x',
      clientMsgId: '1',
    });
    await pause(300);
    expect(await chatPushes(b)).toEqual([]);
    await emit(sb, 'chat:leave', { threadId });
    await call(app, a.token).post(`/v1/chats/${threadId}/messages`, {
      kind: 'text',
      body: 'y',
      clientMsgId: '2',
    });
    await expect.poll(async () => (await chatPushes(b)).length).toBe(1);
  });

  it('accepting a consultation tells both to load the chat', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, null, { available: false });
    const r = await call(app, c.token).post('/v1/consultations', {
      advocateId: a.id,
      matterType: 'property',
      description: 'Boundary dispute with my neighbour about the wall.',
      preferredMode: 'call',
    });
    const [sc, sa] = [await socket(c), await socket(a)];
    const both = [next(sc, 'chat:thread'), next(sa, 'chat:thread')];
    const ok = await call(app, a.token).post(`/v1/consultations/${r.body.id}/accept`, {
      startsAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
      durationMin: 30,
      mode: 'call',
    });
    for (const d of await Promise.all(both)) expect(d).toEqual({ threadId: ok.body.chatThreadId });
  });
});

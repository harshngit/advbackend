import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { purgeAccounts } from '../../jobs/purge-accounts.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import type { PushMessage } from '../../lib/providers/types.js';
import { CHAT } from './chat.config.js';
import { directKey } from './chat.threads.js';

const app = createApp();
const pushes: PushMessage[] = [];
const ID = '0193c4a2-1111-7000-8000-000000000001';

beforeAll(() =>
  setPushProviderForTests({
    name: 'log',
    send: async (m) => {
      pushes.push(m);
      return { ok: true, messageId: `m-${pushes.length}` };
    },
  }),
);
afterAll(() => setPushProviderForTests(null));
beforeEach(async () => {
  await resetState();
  pushes.length = 0;
});

// --- helpers ------------------------------------------------------------------------------------
const as = (p: Person) => call(app, p.token);
const client = (name = 'Client Person') => person(app, 'client', name);
const advocate = (name: string) => responder(app, null, { name, available: false });
const student = (name = 'Law Student') => person(app, 'advocate', name);

async function ask(c: Person, a: Person): Promise<string> {
  const r = await as(c).post('/v1/consultations', {
    advocateId: a.id,
    matterType: 'property',
    description: 'Boundary dispute with my neighbour about the wall.',
    preferredMode: 'call',
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
const slot = () => ({
  startsAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
  durationMin: 30,
  mode: 'call',
});
/** An accepted consultation and its thread. */
async function accepted(c: Person, a: Person) {
  const id = await ask(c, a);
  const r = await as(a).post(`/v1/consultations/${id}/accept`, slot());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(r.body.chatThreadId).toMatch(/^[0-9a-f-]{36}$/);
  return { consultationId: id, threadId: r.body.chatThreadId as string };
}
let n = 0;
const send = (p: Person, threadId: string, body = 'Hello', extra: object = {}) =>
  as(p).post(`/v1/chats/${threadId}/messages`, {
    kind: 'text',
    body,
    clientMsgId: `m-${++n}`,
    ...extra,
  });
async function sent(p: Person, threadId: string, body = 'Hello', extra: object = {}) {
  const r = await send(p, threadId, body, extra);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; createdAt: string };
}
const direct = async (from: Person, to: Person) => {
  const r = await as(from).post('/v1/chats', { memberIds: [to.id] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
};
const thread = async (p: Person, id: string) => (await as(p).get(`/v1/chats/${id}`)).body;
const unreadChat = async (p: Person) =>
  (await as(p).get('/v1/me')).body.counts.unreadChat as number;
const block = (a: Person, b: Person) =>
  db.insertInto('blocks').values({ blocker_id: a.id, blocked_id: b.id }).execute();
/** Pushes run after the response; gives them time, then returns the ones of one event. */
async function pushesTo(p: Person, want: number, type = 'chat.message') {
  const rows = () =>
    db
      .selectFrom('notification_deliveries as d')
      .innerJoin('notifications as x', 'x.id', 'd.notification_id')
      .select(['d.title', 'd.body', 'x.data', 'x.in_list', 'x.deep_link'])
      .where('x.user_id', '=', p.id)
      .where('x.type', '=', type)
      .orderBy('x.created_at')
      .execute();
  const until = Date.now() + (want > 0 ? 3000 : 250);
  let got = await rows();
  while ((want === 0 || got.length < want) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 30));
    got = await rows();
  }
  expect(got).toHaveLength(want);
  return got;
}
const systemLines = async (threadId: string) =>
  (
    await db
      .selectFrom('messages')
      .select('body')
      .where('thread_id', '=', threadId)
      .where('kind', '=', 'system')
      .orderBy('id')
      .execute()
  ).map((m) => m.body);

// --- access -------------------------------------------------------------------------------------
describe('access', () => {
  it('401 without a token on every route', async () => {
    const calls = [
      request(app).get('/v1/chats'),
      request(app).post('/v1/chats').send({}),
      request(app).get(`/v1/chats/${ID}`),
      request(app).get(`/v1/chats/${ID}/messages`),
      request(app).post(`/v1/chats/${ID}/messages`).send({}),
      request(app).post(`/v1/chats/${ID}/read`).send({}),
      request(app).put(`/v1/chats/${ID}/mute`).send({}),
    ];
    for (const r of await Promise.all(calls)) expect(r.status).toBe(401);
  });

  it('404 for someone who is not a member, on every route; nothing in their list', async () => {
    const [c, a, c2, a2] = [
      await client(),
      await advocate('A'),
      await client('C2'),
      await advocate('A2'),
    ];
    const { threadId } = await accepted(c, a);
    const m = await sent(c, threadId);
    for (const p of [c2, a2]) {
      const results = [
        await as(p).get(`/v1/chats/${threadId}`),
        await as(p).get(`/v1/chats/${threadId}/messages`),
        await send(p, threadId),
        await as(p).post(`/v1/chats/${threadId}/read`, { upToMessageId: m.id }),
        await as(p).put(`/v1/chats/${threadId}/mute`, { until: null }),
      ];
      for (const r of results) expect(r.status).toBe(404);
      expect((await as(p).get('/v1/chats')).body.items).toEqual([]);
    }
  });

  it('400 for bad input', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    const bad = [
      await send(c, threadId, '   '),
      await send(c, threadId, 'x'.repeat(CHAT.maxTextChars + 1)),
      await send(c, threadId, 'x', { clientMsgId: '' }),
      await send(c, threadId, 'x', { kind: 'system' }),
      await send(c, threadId, 'x', { senderId: a.id }),
      await as(c).get(`/v1/chats/${threadId}/messages?before=${ID}&after=${ID}`),
      await as(c).get('/v1/chats?kind=group'),
      await as(c).get('/v1/chats?cursor=nope'),
      await as(c).get('/v1/chats/nope'),
      await as(a).post('/v1/chats', { memberIds: [] }),
      await as(a).post('/v1/chats', { memberIds: [c.id, ID] }),
      await as(c).put(`/v1/chats/${threadId}/mute`, {}),
    ];
    for (const r of bad) {
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
    }
    expect((await send(c, threadId, 'x'.repeat(CHAT.maxTextChars))).status).toBe(201);
  });
});

// --- consultation threads -----------------------------------------------------------------------
describe('consultation threads', () => {
  it('opens on accept for both, with a system line that is not unread', async () => {
    const [c, a] = [await client('Rahul'), await advocate('Adv Meera')];
    const id = await ask(c, a);
    expect((await as(c).get(`/v1/consultations/${id}`)).body.chatThreadId).toBeNull();
    expect((await as(c).get('/v1/chats')).body.items).toEqual([]);

    const ok = await as(a).post(`/v1/consultations/${id}/accept`, slot());
    const threadId = ok.body.chatThreadId as string;
    for (const [p, other] of [
      [c, a],
      [a, c],
    ] as const) {
      expect((await as(p).get(`/v1/consultations/${id}`)).body.chatThreadId).toBe(threadId);
      const list = (await as(p).get('/v1/chats?kind=consultation')).body;
      expect(list.nextCursor).toBeNull();
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject({
        id: threadId,
        kind: 'consultation',
        title: other.name,
        subtitle: 'Consultation',
        consultationId: id,
        otherMember: { id: other.id, name: other.name, role: other === a ? 'advocate' : 'client' },
        lastMessage: { kind: 'system', preview: 'Consultation accepted', senderId: null },
        unreadCount: 0,
        readOnly: false,
        blockedByMe: false,
        pinned: false,
        mutedUntil: null,
      });
      expect(await unreadChat(p)).toBe(0);
    }
    const [push] = await pushesTo(c, 1, 'consultation.accepted');
    expect(push!.data).toEqual({ consultationId: id });
  });

  it('opens when the client confirms a proposed time; decline and expiry never open one', async () => {
    const [c, a, b] = [await client(), await advocate('A'), await advocate('B')];
    const id = await ask(c, a);
    const p = await as(a).post(`/v1/consultations/${id}/propose`, slot());
    expect(p.body.chatThreadId).toBeNull();
    const done = await as(c).post(`/v1/consultations/${id}/confirm`, {});
    expect(done.status).toBe(200);
    expect(done.body.chatThreadId).not.toBeNull();

    const other = await ask(c, b);
    const no = await as(b).post(`/v1/consultations/${other}/decline`, {});
    expect(no.status).toBe(200);
    expect(no.body.chatThreadId).toBeNull();
    expect((await as(b).get('/v1/chats')).body.items).toEqual([]);
  });

  it('one thread per pair: the next consultation reuses it; cancel keeps it open', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const first = await accepted(c, a);
    const cancel = await as(a).post(`/v1/consultations/${first.consultationId}/cancel`, {
      reason: 'In court',
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect((await thread(c, first.threadId)).readOnly).toBe(false);
    await sent(c, first.threadId, 'Another day?');

    const second = await accepted(c, a);
    expect(second.threadId).toBe(first.threadId);
    expect((await thread(c, first.threadId)).consultationId).toBe(second.consultationId);
    expect(await systemLines(first.threadId)).toEqual([
      'Consultation accepted',
      'Consultation cancelled',
      'Consultation accepted',
    ]);
    const { count } = await db
      .selectFrom('chat_threads')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .executeTakeFirstOrThrow();
    expect(Number(count)).toBe(1);
  });

  it('completed adds a line, a no-show does not; both stay open', async () => {
    for (const [action, lines] of [
      ['complete', ['Consultation accepted', 'Consultation completed']],
      ['no-show', ['Consultation accepted']],
    ] as const) {
      const [c, a] = [await client(), await advocate('A')];
      const { consultationId, threadId } = await accepted(c, a);
      await db
        .updateTable('consultation_requests')
        .set({
          starts_at: sql<Date>`now() - interval '2 hours'`,
        })
        .where('id', '=', consultationId)
        .execute();
      const r = await as(a).post(`/v1/consultations/${consultationId}/${action}`, {});
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(await systemLines(threadId)).toEqual(lines);
      expect((await thread(a, threadId)).readOnly).toBe(false);
    }
  });

  it('migration 020 backfills accepted requests only, and can run again', async () => {
    const [c, a, b] = [await client(), await advocate('A'), await advocate('B')];
    const { consultationId, threadId } = await accepted(c, a);
    const pending = await ask(c, b);
    await db.updateTable('consultation_requests').set({ chat_thread_id: null }).execute();
    await db.deleteFrom('chat_threads').where('id', '=', threadId).execute();

    const file = await readFile('db/migrations/020_chat.sql', 'utf8');
    for (let i = 0; i < 2; i += 1) await sql.raw(file).execute(db);

    const { chatThreadId } = (await as(c).get(`/v1/consultations/${consultationId}`)).body;
    expect(chatThreadId).not.toBeNull();
    expect(await systemLines(chatThreadId)).toEqual(['Consultation accepted']);
    expect((await as(a).get('/v1/chats')).body.items).toHaveLength(1);
    expect((await as(c).get(`/v1/consultations/${pending}`)).body.chatThreadId).toBeNull();
    await sent(c, chatThreadId);
  });

  it('POST /v1/chats returns the pair thread; a client without one gets 404', async () => {
    const [c, a, b] = [await client(), await advocate('A'), await advocate('B')];
    expect((await as(c).post('/v1/chats', { memberIds: [a.id] })).status).toBe(404);
    // an advocate can't open one with a client either
    expect((await as(a).post('/v1/chats', { memberIds: [c.id] })).status).toBe(404);
    const { threadId } = await accepted(c, a);
    for (const [p, other] of [
      [c, a],
      [a, c],
    ] as const) {
      const r = await as(p).post('/v1/chats', { memberIds: [other.id] });
      expect(r.status).toBe(200);
      expect(r.body.id).toBe(threadId);
      expect(r.body.members).toHaveLength(2);
    }
    expect((await as(c).post('/v1/chats', { memberIds: [b.id] })).status).toBe(404);
  });
});

// --- advocate ↔ advocate --------------------------------------------------------------------------
describe('direct chats', () => {
  it('a verified advocate starts one; the same pair gets the same thread; hidden until written', async () => {
    const [a, b] = [await advocate('A'), await advocate('B')];
    const id = await direct(a, b);
    const again = await as(b).post('/v1/chats', { memberIds: [a.id] });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(id);
    expect((await as(a).get('/v1/chats')).body.items).toHaveLength(1);
    expect((await as(b).get('/v1/chats')).body.items).toEqual([]);
    await sent(a, id, 'Good morning');
    const [item] = (await as(b).get('/v1/chats')).body.items;
    expect(item).toMatchObject({ id, kind: 'direct', title: 'A', unreadCount: 1 });
  });

  it('an unverified advocate cannot start, but can reply', async () => {
    const [a, s] = [await advocate('A'), await student()];
    const r = await as(s).post('/v1/chats', { memberIds: [a.id] });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    const id = await direct(a, s);
    await sent(a, id);
    await sent(s, id, 'Thank you');
  });

  it('404 for a blocked, suspended, leaving or unknown person; 422 for yourself', async () => {
    const a = await advocate('A');
    const blocked = await advocate('Blocked');
    const blocker = await advocate('Blocker');
    const suspended = await responder(app, null, { status: 'suspended', available: false });
    const leaving = await advocate('Leaving');
    await block(a, blocked);
    await block(blocker, a);
    await db
      .updateTable('users')
      .set({ deletion_requested_at: new Date() })
      .where('id', '=', leaving.id)
      .execute();
    for (const id of [blocked.id, blocker.id, suspended.id, leaving.id, ID]) {
      expect((await as(a).post('/v1/chats', { memberIds: [id] })).status).toBe(404);
    }
    const self = await as(a).post('/v1/chats', { memberIds: [a.id] });
    expect(self.status).toBe(422);
    expect(self.body.error.code).toBe('CANNOT_CHAT_WITH_SELF');
  });

  it('10 new chats a day: the 11th is 429, an existing chat still opens, older ones do not count', async () => {
    const a = await advocate('A');
    const others: Person[] = [];
    for (let i = 0; i < CHAT.newDirectPerDay + 1; i += 1) others.push(await student(`S${i}`));
    for (const o of others.slice(0, CHAT.newDirectPerDay)) await direct(a, o);
    const last = others.at(-1)!;
    const r = await as(a).post('/v1/chats', { memberIds: [last.id] });
    expect(r.status).toBe(429);
    expect(r.body.error).toMatchObject({ code: 'CHAT_LIMIT_REACHED' });
    expect(r.body.error.details.retryAt).toBeDefined();
    expect((await as(a).post('/v1/chats', { memberIds: [others[0]!.id] })).status).toBe(200);
    await db
      .updateTable('chat_threads')
      .set({ created_at: sql<Date>`now() - interval '25 hours'` })
      .where('direct_key', '=', directKey(a.id, others[0]!.id))
      .execute();
    expect((await as(a).post('/v1/chats', { memberIds: [last.id] })).status).toBe(201);
  });

  it('5 messages until the other replies; the limit is gone after that', async () => {
    const [a, b] = [await advocate('A'), await advocate('B')];
    const id = await direct(a, b);
    for (let i = 0; i < CHAT.maxBeforeReply; i += 1) await sent(a, id);
    const r = await send(a, id);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'CHAT_WAIT_FOR_REPLY', details: { limit: 5 } });
    await sent(b, id, 'Hi');
    for (let i = 0; i < CHAT.maxBeforeReply + 1; i += 1) await sent(a, id);
  });

  it('the reply limit is for direct chats only', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    for (let i = 0; i < CHAT.maxBeforeReply + 2; i += 1) await sent(c, threadId);
  });
});

// --- messages -------------------------------------------------------------------------------------
describe('messages', () => {
  it('is encrypted at rest; the same clientMsgId is sent once; replies stay in the chat', async () => {
    const [c, a, b] = [await client(), await advocate('A'), await advocate('B')];
    const { threadId } = await accepted(c, a);
    const text = 'My Aadhaar is with the police station';
    const first = await send(c, threadId, text, { clientMsgId: 'same' });
    const second = await send(c, threadId, text, { clientMsgId: 'same' });
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(second.body.id).toBe(first.body.id);
    expect(first.body).toMatchObject({
      threadId,
      kind: 'text',
      senderId: c.id,
      body: text,
      clientMsgId: 'same',
      readBy: { count: 0, all: false },
      deletedAt: null,
      deletedReason: null,
    });
    const row = await db
      .selectFrom('messages')
      .selectAll()
      .where('id', '=', first.body.id)
      .executeTakeFirstOrThrow();
    expect(row.body_encrypted).toBe(true);
    expect(row.body).not.toContain('Aadhaar');

    const reply = await sent(a, threadId, 'Noted', { replyTo: first.body.id });
    expect(reply).toMatchObject({ replyTo: first.body.id });
    const otherId = await direct(a, b);
    const elsewhere = await sent(a, otherId);
    const wrong = await send(a, threadId, 'x', { replyTo: elsewhere.id });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details.fields[0].path).toBe('replyTo');
  });

  it('pages back with before and catches up with after', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await sent(c, threadId, `m${i}`)).id);
    const get = async (q: string) =>
      (await as(a).get(`/v1/chats/${threadId}/messages?${q}`)).body as {
        items: { id: string; clientMsgId: string | null; readBy: unknown }[];
        nextCursor: string | null;
      };
    const p1 = await get('limit=3');
    expect(p1.items.map((m) => m.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(p1.items[0]).toMatchObject({ clientMsgId: null, readBy: null }); // not mine
    const p2 = await get(`limit=3&before=${p1.nextCursor}`);
    expect(p2.items).toHaveLength(3); // m1, m0, the system line
    expect(p2.nextCursor).toBeNull();
    const missed = await get(`limit=2&after=${ids[1]}`);
    expect(missed.items.map((m) => m.id)).toEqual([ids[2], ids[3]]);
    const rest = await get(`after=${missed.nextCursor}`);
    expect(rest.items.map((m) => m.id)).toEqual([ids[4]]);
  });

  it('unread goes up and down; the read pointer only moves forward; the sender sees readBy', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    const m1 = await sent(c, threadId, 'one');
    const m2 = await sent(c, threadId, 'two');
    expect((await thread(a, threadId)).unreadCount).toBe(2);
    expect(await unreadChat(a)).toBe(1);
    expect((await thread(c, threadId)).unreadCount).toBe(0);

    const read = (id: string) => as(a).post(`/v1/chats/${threadId}/read`, { upToMessageId: id });
    expect((await read(m1.id)).status).toBe(204);
    expect((await thread(a, threadId)).unreadCount).toBe(1);
    expect((await read(m2.id)).status).toBe(204);
    expect((await read(m1.id)).status).toBe(204); // no step back
    expect(await unreadChat(a)).toBe(0);
    expect((await read(ID)).status).toBe(404);

    const mine = (await as(c).get(`/v1/chats/${threadId}/messages`)).body.items;
    expect(mine[0]).toMatchObject({ id: m2.id, readBy: { count: 1, all: true } });
    const members = (await thread(c, threadId)).members as {
      id: string;
      lastReadMessageId: string;
    }[];
    expect(members.find((m) => m.id === a.id)!.lastReadMessageId).toBe(m2.id);
  });

  it('sends at most 30 a minute', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    for (let i = 0; i < CHAT.sendPerMinute; i += 1) await sent(c, threadId);
    expect((await send(c, threadId)).status).toBe(429);
    expect((await send(a, threadId)).status).toBe(201);
  });

  it('the list is newest first and pages without gaps', async () => {
    const a = await advocate('A');
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = await direct(a, await student(`S${i}`));
      await sent(a, id, `hello ${i}`);
      ids.unshift(id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const page = (await as(a).get(`/v1/chats?limit=2${q}`)).body;
      seen.push(...page.items.map((t: { id: string }) => t.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids);
  });
});

// --- read-only ------------------------------------------------------------------------------------
describe('read-only', () => {
  it('a block either way: both can read, nobody can write, same neutral words; unblock restores', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    await sent(c, threadId);
    await block(c, a);
    for (const p of [c, a]) {
      const r = await send(p, threadId);
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({
        code: 'CHAT_READ_ONLY',
        message: "You can't send messages in this chat.",
      });
      expect(JSON.stringify(r.body)).not.toMatch(/block/i);
      const t = await thread(p, threadId);
      expect(t.readOnly).toBe(true);
      expect(t.blockedByMe).toBe(p === c); // the other side is never told
      expect((await as(p).get(`/v1/chats/${threadId}/messages`)).body.items).toHaveLength(2);
    }
    await db.deleteFrom('blocks').execute();
    await sent(a, threadId);
  });

  it('a suspended advocate or an account being deleted', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    const status = (s: string) =>
      db.updateTable('advocate_profiles').set({ status: s }).where('user_id', '=', a.id).execute();
    await status('suspended');
    expect((await send(c, threadId)).body.error.code).toBe('CHAT_READ_ONLY');
    await status('verified');
    await sent(c, threadId);
    await db
      .updateTable('users')
      .set({ deletion_requested_at: new Date() })
      .where('id', '=', a.id)
      .execute();
    expect((await send(c, threadId)).body.error.code).toBe('CHAT_READ_ONLY');
  });
});

// --- push -----------------------------------------------------------------------------------------
describe('push', () => {
  it('generic text with ids and a deep link; not in the bell list, its count or "read all"', async () => {
    const [c, a] = [await client('Rahul'), await advocate('A')];
    const { threadId } = await accepted(c, a);
    const before = (await as(a).get('/v1/me')).body.counts.notifications;
    const m = await sent(c, threadId, 'SECRET words');
    const [p] = await pushesTo(a, 1);
    expect(p).toMatchObject({ title: 'New message', body: null, in_list: false });
    expect(p!.data).toEqual({ threadId, messageId: m.id });
    expect(p!.deep_link).toContain(`chat/${threadId}`);
    expect(JSON.stringify([p, pushes])).not.toContain('SECRET');
    expect(JSON.stringify([p, pushes.filter((x) => x.title === 'New message')])).not.toContain(
      'Rahul',
    );
    await pushesTo(c, 0); // never the sender

    expect((await as(a).get('/v1/me')).body.counts.notifications).toBe(before);
    const bell = (await as(a).get('/v1/notifications')).body.items as { type: string }[];
    expect(bell.some((x) => x.type === 'chat.message')).toBe(false);
  });

  it('with lock-screen details: the sender name, never the text', async () => {
    const [c, a] = [await client('Rahul'), await advocate('A')];
    const { threadId } = await accepted(c, a);
    await db
      .insertInto('notification_settings')
      .values({ user_id: a.id, show_details_on_lock_screen: true })
      .onConflict((oc) => oc.column('user_id').doUpdateSet({ show_details_on_lock_screen: true }))
      .execute();
    await sent(c, threadId, 'SECRET words');
    const [p] = await pushesTo(a, 1);
    expect(p).toMatchObject({ title: 'New message from Rahul', body: null });
  });

  it('muted: no push but still unread; unmuted again: push', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    const until = new Date(Date.now() + 3600_000).toISOString();
    const r = await as(a).put(`/v1/chats/${threadId}/mute`, { until });
    expect(r.body).toEqual({ mutedUntil: until });
    expect((await thread(a, threadId)).mutedUntil).toBe(until);
    await sent(c, threadId);
    await pushesTo(a, 0);
    expect(await unreadChat(a)).toBe(1);
    expect((await as(a).put(`/v1/chats/${threadId}/mute`, { until: null })).body).toEqual({
      mutedUntil: null,
    });
    await sent(c, threadId);
    await pushesTo(a, 1);
  });

  it('no device: nothing is written; the cleanup deletes hidden rows after 90 days', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    await sent(c, threadId);
    await pushesTo(a, 1);
    await db
      .updateTable('sessions')
      .set({ push_token: null })
      .where('user_id', '=', a.id)
      .execute();
    await sent(c, threadId);
    await pushesTo(a, 1);

    const job = PERIODIC_JOBS.find((j) => j.name === 'retention.notifications')!;
    const hidden = async () =>
      (await db.selectFrom('notifications').select('id').where('in_list', '=', false).execute())
        .length;
    await job.run('delete');
    expect(await hidden()).toBe(1);
    await db
      .updateTable('notifications')
      .set({ created_at: sql<Date>`now() - interval '91 days'` })
      .execute();
    const listed = (
      await db.selectFrom('notifications').select('id').where('in_list', '=', true).execute()
    ).length;
    expect(await job.run('report')).toMatchObject({ wouldDeleteHiddenNotifications: 1 });
    expect(await hidden()).toBe(1);
    expect(await job.run('delete')).toMatchObject({ deletedHiddenNotifications: 1 });
    expect(await hidden()).toBe(0);
    expect(
      (await db.selectFrom('notifications').select('id').execute()).length, // unread bell rows stay
    ).toBe(listed);
  });
});

// --- SOS threads ------------------------------------------------------------------------------------
describe('SOS chats', () => {
  async function scene() {
    const c = await client('Rahul');
    const a = await responder(app, northKm(1), { name: 'Adv Near' });
    const r = await as(c).post('/v1/sos', { category: 'A', location: { ...PUNE, accuracyM: 10 } });
    const id = r.body.incident.id as string;
    await as(c).post(`/v1/sos/${id}/send-now`);
    expect((await as(a).post(`/v1/sos/${id}/accept`)).status).toBe(200);
    const t = await db
      .selectFrom('chat_threads')
      .select('id')
      .where('sos_incident_id', '=', id)
      .executeTakeFirstOrThrow();
    return { c, a, id, threadId: t.id };
  }

  it('system lines do not count as unread; pinned first; a real message counts', async () => {
    const { c, a, threadId } = await scene();
    expect((await systemLines(threadId)).length).toBeGreaterThan(0);
    expect(await unreadChat(c)).toBe(0);
    expect(await unreadChat(a)).toBe(0);
    const other = await advocate('Later');
    await sent(other, await direct(other, a));
    const items = (await as(a).get('/v1/chats')).body.items;
    expect(items[0]).toMatchObject({ id: threadId, kind: 'sos', title: 'SOS', pinned: true });
    expect(items[0].otherMember).toBeNull();
    await sent(c, threadId, 'Please come');
    expect(await unreadChat(a)).toBe(2);
    const [p] = await pushesTo(a, 2);
    expect(p!.title).toBe('New message');
  });

  it('read-only when the SOS ends; a withdrawn responder reads up to then and no more', async () => {
    const { c, a, id, threadId } = await scene();
    await sent(c, threadId, 'before');
    expect((await as(a).post(`/v1/sos/${id}/withdraw`, {})).status).toBeLessThan(300);
    await sent(c, threadId, 'after');
    expect((await thread(a, threadId)).readOnly).toBe(true);
    const seen = (await as(a).get(`/v1/chats/${threadId}/messages`)).body.items as {
      body: string;
    }[];
    expect(seen.some((m) => m.body === 'before')).toBe(true);
    expect(seen.some((m) => m.body === 'after')).toBe(false);
    expect((await send(a, threadId)).body.error.code).toBe('CHAT_READ_ONLY');
    expect((await as(a).get('/v1/chats')).body.items).toEqual([]);
    expect(await unreadChat(a)).toBe(0);

    await db
      .updateTable('sos_incidents')
      .set({ status: 'resolved', resolution: 'marked_safe' })
      .where('id', '=', id)
      .execute();
    expect((await send(c, threadId)).body.error.code).toBe('CHAT_READ_ONLY');
    expect((await thread(c, threadId)).pinned).toBe(false);
  });
});

// --- account purge ------------------------------------------------------------------------------------
describe('account purge', () => {
  const due = (p: Person) =>
    db
      .updateTable('users')
      .set({ deletion_requested_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', p.id)
      .execute();

  it('erases what the person wrote; the other side keeps the chat; an empty chat goes', async () => {
    const [c, a] = [await client(), await advocate('A')];
    const { threadId } = await accepted(c, a);
    const m = await sent(a, threadId, 'Private advice');
    await sent(c, threadId, 'Thanks');
    await due(a);
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });

    const row = await db
      .selectFrom('messages')
      .selectAll()
      .where('id', '=', m.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ sender_id: null, body: null });
    const t = await thread(c, threadId);
    expect(t).toMatchObject({ title: 'Deleted user', otherMember: null, readOnly: true });
    const items = (await as(c).get(`/v1/chats/${threadId}/messages`)).body.items as {
      id: string;
      body: string | null;
      deletedReason: string | null;
    }[];
    expect(items.find((x) => x.id === m.id)).toMatchObject({
      body: null,
      deletedReason: 'account_deleted',
    });
    expect(items[0]!.body).toBe('Thanks');
    expect((await send(c, threadId)).body.error.code).toBe('CHAT_READ_ONLY');

    await due(c);
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });
    for (const table of ['chat_threads', 'messages', 'chat_members'] as const) {
      expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
    }
  });

  it('the last message of a purged sender shows "Deleted user · message removed"', async () => {
    const [a, b] = [await advocate('A'), await advocate('B')];
    const id = await direct(a, b);
    await sent(a, id);
    await due(a);
    await purgeAccounts();
    expect((await as(b).get('/v1/chats')).body.items[0].lastMessage.preview).toBe(
      'Deleted user · message removed',
    );
  });
});

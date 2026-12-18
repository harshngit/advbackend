import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { stopRealtime } from '../../../tests/helpers/realtime.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { setRealtimeServer } from '../../realtime/publish.js';
import { attachRealtime, REALTIME_PATH, type RealtimeHandle } from '../../realtime/server.js';
import { repairGroupOwners } from './chat.groups.js';
import { countChatToPurge, purgeChat } from './chat.retention.js';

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
  await stopRealtime(rt, server, sockets);
  setPushProviderForTests(null);
});
beforeEach(async () => {
  await resetState();
  setRealtimeServer(rt.io);
});
afterEach(() => {
  for (const s of sockets.splice(0)) s.disconnect();
});
const pause = (ms = 200) => new Promise((r) => setTimeout(r, ms));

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

const G = '/v1/chats';
const adv = (name: string, status = 'verified') =>
  responder(app, null, { name, status, available: false });
async function group(owner: Person, members: Person[], title = 'Pune bar friends') {
  const r = await call(app, owner.token).post(`${G}/groups`, {
    title,
    memberIds: members.map((m) => m.id),
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}
const send = async (p: Person, id: string, body = 'Hello group') => {
  const r = await call(app, p.token).post(`${G}/${id}/messages`, {
    kind: 'text',
    body,
    clientMsgId: randomUUID(),
  });
  expect(r.status).toBe(201);
  return r.body as { id: string; readBy: { count: number; all: boolean } | null };
};
/** Chat pushes are sent after the reply: wait until they settle. */
const pushes = async (p: Person) => {
  await pause(250);
  return count(p);
};
const count = (p: Person) =>
  db
    .selectFrom('notifications')
    .select('id')
    .where('user_id', '=', p.id)
    .where('type', '=', 'chat.message')
    .execute()
    .then((r) => r.length);

describe('group chats (Module 16c)', () => {
  it('create: everyone sees it, owner role, system line not unread, generic push', async () => {
    const [a1, a2, a3] = [await adv('Anil'), await adv('Bela'), await adv('Chetan')];
    const id = await group(a1, [a2, a3]);
    for (const p of [a1, a2, a3]) {
      const list = await call(app, p.token).get(G);
      const t = list.body.items.find((x: { id: string }) => x.id === id);
      expect(t).toMatchObject({
        kind: 'group',
        title: 'Pune bar friends',
        subtitle: '3 members',
        unreadCount: 0,
        readOnly: false,
        otherMember: null,
        group: { memberCount: 3, myRole: p === a1 ? 'owner' : 'member' },
      });
      expect(t.lastMessage.kind).toBe('system');
    }
    const detail = await call(app, a2.token).get(`${G}/${id}`);
    expect(detail.body.members.map((m: { groupRole: string }) => m.groupRole).sort()).toEqual([
      'member',
      'member',
      'owner',
    ]);
    const msgs = await call(app, a2.token).get(`${G}/${id}/messages`);
    expect(msgs.body.items[0]).toMatchObject({ kind: 'system', senderId: null });
    expect(msgs.body.items[0].body).toContain('created the group');
    await send(a1, id, 'Secret plan');
    expect(await pushes(a2)).toBe(1);
    const n = await db.selectFrom('notification_deliveries').select(['title', 'body']).execute();
    expect(JSON.stringify(n)).not.toContain('Secret plan');
  });

  it('who can be added: unverified, clients, blocked either way → one neutral 422; clients 403', async () => {
    const a1 = await adv('Anil');
    const a2 = await adv('Bela');
    const a4 = await adv('Dev');
    const a5 = await adv('Unverified', 'pending');
    const c1 = await person(app, 'client');
    const id = await group(a1, [a2]);
    for (const who of [a5, c1]) {
      const r = await call(app, a1.token).post(`${G}/${id}/members`, { userIds: [who.id] });
      expect([r.status, r.body.error.code]).toEqual([422, 'MEMBERS_NOT_AVAILABLE']);
    }
    // a block between a2 and a4 doesn't stop a1 adding a4
    await call(app, a2.token).post(`/v1/users/${a4.id}/block`);
    expect(
      (await call(app, a1.token).post(`${G}/${id}/members`, { userIds: [a4.id] })).status,
    ).toBe(200);
    // a2 (made admin) can't add someone who blocked a2: neutral, never "blocked"
    await call(app, a1.token).put(`${G}/${id}/members/${a2.id}/role`, { role: 'admin' });
    const a6 = await adv('Esha');
    await call(app, a6.token).post(`/v1/users/${a2.id}/block`);
    const r = await call(app, a2.token).post(`${G}/${id}/members`, { userIds: [a6.id] });
    expect([r.status, r.body.error.code]).toEqual([422, 'MEMBERS_NOT_AVAILABLE']);
    expect(JSON.stringify(r.body)).not.toMatch(/block/i);
    // blocking doesn't remove anyone from the group
    expect((await call(app, a4.token).get(`${G}/${id}`)).status).toBe(200);
    // clients: 403 on group routes, 404 on the chat itself
    for (const [m, p] of [
      ['post', `${G}/groups`],
      ['post', `${G}/${id}/members`],
      ['post', `${G}/${id}/leave`],
      ['patch', `${G}/${id}/group`],
    ] as const) {
      const res = await (m === 'post'
        ? call(app, c1.token).post(p, { title: 'x', memberIds: [a1.id], userIds: [a1.id] })
        : call(app, c1.token).patch(p, { title: 'x' }));
      expect(res.status).toBe(403);
    }
    expect((await call(app, c1.token).get(`${G}/${id}`)).status).toBe(404);
    // unverified advocate can't create
    const cr = await call(app, a5.token).post(`${G}/groups`, { title: 'x', memberIds: [a1.id] });
    expect([cr.status, cr.body.error.code]).toEqual([403, 'ADVOCATE_NOT_VERIFIED']);
    expect((await request(app).post(`${G}/groups`).send({})).status).toBe(401);
  });

  it('role matrix: member / admin / owner / non-member', async () => {
    const [o, ad, m1, m2, out, extra] = [
      await adv('Owner'),
      await adv('Admin'),
      await adv('Mem One'),
      await adv('Mem Two'),
      await adv('Outsider'),
      await adv('Extra'),
    ];
    const id = await group(o, [ad, m1, m2]);
    const as = (p: Person) => call(app, p.token);
    // member: nothing
    expect((await as(m1).post(`${G}/${id}/members`, { userIds: [extra.id] })).status).toBe(403);
    expect((await as(m1).patch(`${G}/${id}/group`, { title: 'New' })).status).toBe(403);
    expect((await as(m1).del(`${G}/${id}/members/${m2.id}`)).status).toBe(403);
    expect((await as(m1).put(`${G}/${id}/members/${m2.id}/role`, { role: 'admin' })).status).toBe(
      403,
    );
    expect((await as(m1).del(`${G}/${id}`)).status).toBe(403);
    // owner makes ad an admin → chat:group to members + system line
    const s = await socket(m1);
    const seen: unknown[] = [];
    s.on('chat:group', (d) => seen.push(d));
    const r = await as(o).put(`${G}/${id}/members/${ad.id}/role`, { role: 'admin' });
    expect(r.status).toBe(200);
    // admin: add, rename, remove members; not admins/owner, not roles, not delete
    expect((await as(ad).post(`${G}/${id}/members`, { userIds: [extra.id] })).status).toBe(200);
    const ren = await as(ad).patch(`${G}/${id}/group`, { title: 'Renamed' });
    expect([ren.status, ren.body.title]).toEqual([200, 'Renamed']);
    expect((await as(ad).del(`${G}/${id}/members/${o.id}`)).status).toBe(403);
    expect((await as(ad).put(`${G}/${id}/members/${m1.id}/role`, { role: 'admin' })).status).toBe(
      403,
    );
    expect((await as(ad).del(`${G}/${id}`)).status).toBe(403);
    expect((await as(ad).del(`${G}/${id}/members/${m2.id}`)).status).toBe(204);
    await pause();
    expect(seen.length).toBeGreaterThanOrEqual(3);
    const lines = (await as(m1).get(`${G}/${id}/messages`)).body.items
      .filter((x: { kind: string }) => x.kind === 'system')
      .map((x: { body: string }) => x.body);
    expect(lines.join('|')).toMatch(/made Admin an admin.*|.*changed the group name to "Renamed"/);
    // non-member: 404 everywhere
    for (const res of [
      await as(out).get(`${G}/${id}`),
      await as(out).post(`${G}/${id}/members`, { userIds: [extra.id] }),
      await as(out).patch(`${G}/${id}/group`, { title: 'x' }),
      await as(out).post(`${G}/${id}/leave`),
      await as(out).del(`${G}/${id}`),
    ]) {
      expect(res.status).toBe(404);
    }
    // owner can't be demoted; owner deletes the group
    expect((await as(o).put(`${G}/${id}/members/${o.id}/role`, { role: 'member' })).status).toBe(
      422,
    );
    expect((await as(o).del(`${G}/${id}`)).status).toBe(204);
    expect((await as(m1).get(`${G}/${id}`)).status).toBe(404);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', id)
      .execute();
    expect(audit.map((x) => x.action)).toContain('chat.group_delete');
  });

  it('limits: 20 per request, 50 members, 5 new groups a day', async () => {
    const o = await adv('Owner');
    const many: Person[] = [];
    for (let i = 0; i < 50; i += 1) many.push(await adv(`Adv ${i}`));
    const tooMany = await call(app, o.token).post(`${G}/groups`, {
      title: 'Big',
      memberIds: many.slice(0, 21).map((p) => p.id),
    });
    expect(tooMany.status).toBe(400);
    const id = await group(o, many.slice(0, 20));
    expect(
      (
        await call(app, o.token).post(`${G}/${id}/members`, {
          userIds: many.slice(20, 40).map((p) => p.id),
        })
      ).status,
    ).toBe(200);
    // 41 now; 10 more = 51 → full
    const full = await call(app, o.token).post(`${G}/${id}/members`, {
      userIds: many.slice(40, 50).map((p) => p.id),
    });
    expect([full.status, full.body.error.code]).toEqual([422, 'GROUP_FULL']);
    const nine = await call(app, o.token).post(`${G}/${id}/members`, {
      userIds: many.slice(40, 49).map((p) => p.id),
    });
    expect(nine.body.group.memberCount).toBe(50);
    for (let i = 0; i < 4; i += 1) await group(o, [many[0]!], `G${i}`);
    const sixth = await call(app, o.token).post(`${G}/groups`, {
      title: 'G6',
      memberIds: [many[0]!.id],
    });
    expect([sixth.status, sixth.body.error.code]).toEqual([429, 'GROUP_LIMIT_REACHED']);
  }, 120_000);

  it('owner leaves → oldest admin (else oldest member) owns it; last one out deletes it', async () => {
    const [a1, a2, a3] = [await adv('One'), await adv('Two'), await adv('Three')];
    const id = await group(a1, [a2, a3]);
    await call(app, a1.token).put(`${G}/${id}/members/${a3.id}/role`, { role: 'admin' });
    expect((await call(app, a1.token).post(`${G}/${id}/leave`)).status).toBe(204);
    expect((await call(app, a1.token).get(`${G}/${id}`)).status).toBe(404);
    expect((await call(app, a3.token).get(`${G}/${id}`)).body.group.myRole).toBe('owner');
    await call(app, a3.token).post(`${G}/${id}/leave`);
    expect((await call(app, a2.token).get(`${G}/${id}`)).body.group.myRole).toBe('owner');
    await call(app, a2.token).post(`${G}/${id}/leave`);
    expect(
      await db.selectFrom('chat_threads').select('id').where('id', '=', id).execute(),
    ).toHaveLength(0);
  });

  it('removed member loses the chat at once: 404, no pushes, no socket events', async () => {
    const [a1, a2, a4] = [await adv('One'), await adv('Two'), await adv('Four')];
    const id = await group(a1, [a2, a4]);
    await send(a1, id, 'Before');
    const s4 = await socket(a4);
    const events: { e: string; d: unknown }[] = [];
    s4.onAny((e, d) => events.push({ e, d }));
    await s4.timeout(3000).emitWithAck('chat:join', { threadId: id });
    expect((await call(app, a1.token).del(`${G}/${id}/members/${a4.id}`)).status).toBe(204);
    await pause();
    expect(events.some((x) => x.e === 'chat:group' && (x.d as { removed: boolean }).removed)).toBe(
      true,
    );
    const before = await pushes(a4);
    events.length = 0;
    await send(a1, id, 'After');
    await pause(300);
    expect(events.filter((x) => x.e.startsWith('chat:'))).toHaveLength(0);
    expect(await pushes(a4)).toBe(before);
    expect((await call(app, a4.token).get(`${G}/${id}`)).status).toBe(404);
    expect((await call(app, a4.token).get(`${G}/${id}/messages`)).status).toBe(404);
    const list = await call(app, a4.token).get(G);
    expect(list.body.items.some((x: { id: string }) => x.id === id)).toBe(false);
  });

  it('read count per message; mute stops pushes; system lines never unread', async () => {
    const [a1, a2, a3] = [await adv('One'), await adv('Two'), await adv('Three')];
    const id = await group(a1, [a2, a3]);
    await call(app, a3.token).put(`${G}/${id}/mute`, {
      until: new Date(Date.now() + 3600_000).toISOString(),
    });
    const m = await send(a1, id);
    expect(m.readBy).toEqual({ count: 0, all: false });
    expect(await pushes(a2)).toBe(1);
    expect(await pushes(a3)).toBe(0);
    expect((await call(app, a2.token).get(G)).body.items[0].unreadCount).toBe(1);
    await call(app, a2.token).post(`${G}/${id}/read`, { upToMessageId: m.id });
    let mine = (await call(app, a1.token).get(`${G}/${id}/messages`)).body.items[0];
    expect(mine.readBy).toEqual({ count: 1, all: false });
    await call(app, a3.token).post(`${G}/${id}/read`, { upToMessageId: m.id });
    mine = (await call(app, a1.token).get(`${G}/${id}/messages`)).body.items[0];
    expect(mine.readBy).toEqual({ count: 2, all: true });
    await call(app, a1.token).patch(`${G}/${id}/group`, { title: 'New name' });
    expect((await call(app, a2.token).get(G)).body.items[0].unreadCount).toBe(0);
  });

  it('owner / admin delete anyone’s message (audited); members only their own; reports work', async () => {
    const [a1, a2, a3] = [await adv('One'), await adv('Two'), await adv('Three')];
    const id = await group(a1, [a2, a3]);
    await call(app, a1.token).put(`${G}/${id}/members/${a2.id}/role`, { role: 'admin' });
    const m3 = await send(a3, id, 'Spam from three');
    const m1 = await send(a1, id, 'From owner');
    expect((await call(app, a3.token).del(`${G}/${id}/messages/${m1.id}`)).status).toBe(404);
    expect((await call(app, a2.token).del(`${G}/${id}/messages/${m3.id}`)).status).toBe(204);
    const row = (await call(app, a3.token).get(`${G}/${id}/messages`)).body.items.find(
      (x: { id: string }) => x.id === m3.id,
    );
    expect(row).toMatchObject({ deletedReason: 'group_admin', body: null });
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_id'])
      .where('target_id', '=', m3.id)
      .execute();
    expect(audit).toEqual([{ action: 'chat.group_message_delete', actor_id: a2.id }]);
    const mod = await signedInAdmin(app, ['moderator']);
    const rep = await call(app, a3.token).post(`${G}/${id}/messages/${m1.id}/report`, {
      reason: 'abuse',
    });
    expect(rep.status).toBe(201);
    const view = await request(app)
      .get(`/v1/admin/reports/${rep.body.reportId}`)
      .set(bearer(mod.accessToken));
    expect(view.body.message).toMatchObject({ id: m1.id, body: 'From owner' });
    const bell = await request(app).get('/v1/admin/notifications').set(bearer(mod.accessToken));
    const alert = bell.body.items.find((x: { type: string }) => x.type === 'content.reported');
    expect(alert).toBeTruthy();
    expect(JSON.stringify(alert)).not.toContain('From owner');
  });

  it('account purge passes ownership on; purge (report mode) counts empty groups, deletes nothing', async () => {
    const [a1, a2, a3] = [await adv('One'), await adv('Two'), await adv('Three')];
    const id = await group(a1, [a2, a3]);
    await db
      .deleteFrom('chat_members')
      .where('thread_id', '=', id)
      .where('user_id', '=', a1.id)
      .execute();
    await db.transaction().execute((trx) => repairGroupOwners(trx, [id]));
    expect((await call(app, a2.token).get(`${G}/${id}`)).body.group.myRole).toBe('owner');
    await db.deleteFrom('chat_members').where('thread_id', '=', id).execute();
    const counted = await countChatToPurge();
    expect(counted.wouldDeleteThreads).toBe(1);
    expect(
      await db.selectFrom('chat_threads').select('id').where('id', '=', id).execute(),
    ).toHaveLength(1);
    expect((await purgeChat()).deletedThreads).toBe(1);
  });
});

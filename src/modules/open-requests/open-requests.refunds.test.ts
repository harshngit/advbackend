import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer } from '../../../tests/helpers/auth.js';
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
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { balanceOf, moveCredits } from '../credits/credits.service.js';
import { pushNearby, quietHours, runOpenRequestsTick } from './open-requests.jobs.js';

const app = createApp();
const sent: { title: string; body: string | null }[] = [];
beforeAll(() =>
  setPushProviderForTests({
    name: 'log',
    send: async (m: { title: string; body: string | null }) => {
      sent.push({ title: m.title, body: m.body });
      return { ok: true, messageId: 'x' };
    },
  } as never),
);
afterAll(() => setPushProviderForTests(null));
beforeEach(async () => {
  await resetState();
  sent.length = 0;
});

const R = '/v1/open-requests';
const NOON = new Date('2026-12-18T06:30:00Z'); // 12:00 India time
const body = (over: object = {}) => ({
  matterType: 'family',
  description: 'Need help with a custody matter for my two children.',
  areaText: 'Kothrud, Pune',
  urgency: 'this_week',
  preferredMode: 'in_person',
  ...northKm(1.3),
  ...over,
});
async function adv(opts: { areas?: string[]; available?: boolean; at?: object | null } = {}) {
  const a = await responder(app, (opts.at === undefined ? PUNE : opts.at) as never, {
    available: opts.available ?? true,
  });
  await db
    .updateTable('advocate_profiles')
    .set({ practice_areas: opts.areas ?? ['family'] })
    .where('user_id', '=', a.id)
    .execute();
  await db
    .transaction()
    .execute((trx) =>
      moveCredits(trx, { advocateId: a.id, delta: 5, kind: 'starting', opKey: randomUUID() }),
    );
  return a;
}
async function post(c: Person, over: object = {}) {
  const r = await call(app, c.token).post(R, body(over));
  expect(r.status).toBe(201);
  return r.body.id as string;
}
async function accept(a: Person, id: string) {
  const r = await call(app, a.token).post(`${R}/${id}/accept`, { credits: 1 });
  expect(r.status).toBe(201);
  return r.body as { chatThreadId: string };
}
const write = (p: Person, threadId: string) =>
  call(app, p.token).post(`/v1/chats/${threadId}/messages`, {
    kind: 'text',
    body: 'Hello',
    clientMsgId: randomUUID(),
  });
const refunds = (id: string) =>
  db
    .selectFrom('credit_ledger')
    .select(['delta', 'note'])
    .where('advocate_id', '=', id)
    .where('kind', '=', 'refund')
    .execute();
async function sums(...people: Person[]) {
  for (const p of people) {
    const rows = await db
      .selectFrom('credit_ledger')
      .select('delta')
      .where('advocate_id', '=', p.id)
      .execute();
    expect(rows.reduce((n, r) => n + r.delta, 0)).toBe(await balanceOf(db, p.id));
  }
}
const bell = (id: string, type: string) =>
  db
    .selectFrom('notifications')
    .selectAll()
    .where('user_id', '=', id)
    .where('type', '=', type)
    .execute();

describe('refunds', () => {
  it('close: refunded unless the client wrote to them; once only', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const [a1, a3, a4] = [await adv(), await adv(), await adv()];
    const t1 = await accept(a1, id);
    await accept(a3, id);
    await accept(a4, id);
    expect((await write(c, t1.chatThreadId)).status).toBe(201);
    await call(app, c.token).post(`${R}/${id}/close`, {
      reason: 'found_advocate',
      advocateId: a1.id,
    });
    expect(await balanceOf(db, a1.id)).toBe(4);
    expect([await balanceOf(db, a3.id), await balanceOf(db, a4.id)]).toEqual([5, 5]);
    expect(await refunds(a3.id)).toEqual([{ delta: 1, note: 'closed' }]);
    expect(await bell(a3.id, 'credits.refunded')).toHaveLength(1);
    expect(await bell(a1.id, 'credits.refunded')).toHaveLength(0);
    const view = await call(app, a3.token).get(`${R}/${id}`);
    expect(view.body.refundedAt).toEqual(expect.any(String));
    // the 72 h job later gives nothing more
    await db
      .updateTable('open_request_advocates')
      .set({ accepted_at: new Date(Date.now() - 80 * 3600_000) })
      .execute();
    expect((await runOpenRequestsTick()).refunded).toBe(0);
    expect(await balanceOf(db, a1.id)).toBe(4);
    await sums(a1, a3, a4);
  });

  it('72 hours without a word from the client → refunded by the job', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const [a, b] = [await adv(), await adv()];
    const ta = await accept(a, id);
    const tb = await accept(b, id);
    expect((await write(a, ta.chatThreadId)).status).toBe(201); // the advocate writing doesn't count
    expect((await write(c, tb.chatThreadId)).status).toBe(201);
    expect((await runOpenRequestsTick()).refunded).toBe(0);
    await db
      .updateTable('open_request_advocates')
      .set({ accepted_at: new Date(Date.now() - 73 * 3600_000) })
      .execute();
    // the client's message is now "before the accept" for b: move it after
    await sql`update messages set created_at = now() where sender_id = ${c.id}`.execute(db);
    expect((await runOpenRequestsTick()).refunded).toBe(1);
    expect(await refunds(a.id)).toEqual([{ delta: 1, note: 'no_reply' }]);
    expect(await refunds(b.id)).toEqual([]);
    expect((await runOpenRequestsTick()).refunded).toBe(0);
    await sums(a, b);
  });

  it('the client blocks the advocate before writing → refunded; after writing → not', async () => {
    const c = await person(app, 'client');
    const c2 = await person(app, 'client');
    const a = await adv();
    await accept(a, await post(c));
    const t2 = await accept(a, await post(c2));
    await write(c2, t2.chatThreadId);
    expect((await call(app, c.token).post(`/v1/users/${a.id}/block`)).status).toBe(201);
    expect((await call(app, c2.token).post(`/v1/users/${a.id}/block`)).status).toBe(201);
    expect(await refunds(a.id)).toEqual([{ delta: 1, note: 'blocked' }]);
    expect(await balanceOf(db, a.id)).toBe(4);
    // the advocate blocking the client: no refund
    const b = await adv();
    const c3 = await person(app, 'client');
    await accept(b, await post(c3));
    await call(app, b.token).post(`/v1/users/${c3.id}/block`);
    expect(await refunds(b.id)).toEqual([]);
  });

  it('the client deletes their account → requests closed, unanswered accepts refunded', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const a = await adv();
    await accept(a, id);
    const del = await request(app).delete('/v1/me').set(bearer(c.token)).send({});
    expect(del.status).toBeLessThan(300);
    expect(await refunds(a.id)).toEqual([{ delta: 1, note: 'account_deleted' }]);
    const row = await db
      .selectFrom('open_requests')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('closed');
  });
});

describe('reports', () => {
  it('reported as fake → a moderator removes it: everyone refunded, audited, alert without text', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const [a1, a2, a3] = [await adv(), await adv(), await adv()];
    const t1 = await accept(a1, id);
    await accept(a2, id);
    await write(c, t1.chatThreadId);
    const mod = await signedInAdmin(app, ['moderator']);
    const r = await call(app, a1.token).post(`${R}/${id}/report`, {
      reason: 'fake',
      note: 'Asks for money',
    });
    expect(r.status).toBe(201);
    expect((await call(app, a1.token).post(`${R}/${id}/report`, { reason: 'fake' })).status).toBe(
      200,
    );
    expect((await call(app, a3.token).post(`${R}/${id}/report`, { reason: 'boring' })).status).toBe(
      400,
    );
    expect((await call(app, c.token).post(`${R}/${id}/report`, { reason: 'fake' })).status).toBe(
      403,
    );
    const alerts = await db
      .selectFrom('admin_notifications')
      .selectAll()
      .where('admin_id', '=', mod.id)
      .execute();
    expect(alerts.map((n) => [n.type, n.body])).toEqual([['open_request.reported', null]]);
    expect(JSON.stringify(alerts)).not.toContain('custody');

    const admin = (path: string, b?: object) =>
      b
        ? request(app).post(path).set(bearer(mod.accessToken)).send(b)
        : request(app).get(path).set(bearer(mod.accessToken));
    const list = await admin('/v1/admin/reports?targetType=open_request');
    expect(list.body.items).toHaveLength(1);
    const detail = await admin(`/v1/admin/reports/${r.body.reportId}`);
    expect(detail.body.openRequest).toMatchObject({
      id,
      status: 'open',
      acceptCount: 2,
    });
    const done = await admin(`/v1/admin/reports/${r.body.reportId}/resolve`, {
      action: 'remove',
      note: 'Fake',
    });
    expect(done.status).toBe(200);
    expect(done.body.openRequest.status).toBe('removed');
    expect([await balanceOf(db, a1.id), await balanceOf(db, a2.id)]).toEqual([5, 5]);
    expect((await call(app, c.token).get(`${R}/mine/${id}`)).body.status).toBe('removed');
    expect((await call(app, a3.token).get(`${R}/${id}`)).status).toBe(404);
    const audits = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', id)
      .orderBy('created_at')
      .execute();
    expect(audits.map((a) => a.action).sort()).toEqual(
      ['credits.refund', 'credits.refund', 'open_request.remove'].sort(),
    );
    await sums(a1, a2);
  });
});

describe('pushes', () => {
  it('nearby: available advocates with the practice area, generic text, caps, quiet hours', async () => {
    const c = await person(app, 'client');
    const fit = await adv();
    const otherArea = await adv({ areas: ['criminal'] });
    const away = await adv({ available: false });
    const far = await adv({ at: northKm(30) });
    const id = await post(c);
    expect(quietHours(new Date('2026-12-18T16:00:00Z'))).toBe(true); // 21:30 IST
    expect(await pushNearby(new Date('2026-12-18T16:00:00Z'))).toEqual({ notified: 0, pushed: 0 });
    expect(await pushNearby(NOON)).toEqual({ notified: 1, pushed: 1 });
    const rows = await bell(fit.id, 'open_request.nearby');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ in_list: false, title: 'New client request near you' });
    expect(JSON.stringify(rows[0]!.data)).toBe(JSON.stringify({ requestId: id }));
    for (const p of [otherArea, away, far])
      expect(await bell(p.id, 'open_request.nearby')).toEqual([]);
    expect(sent.at(-1)).toEqual({
      title: 'New client request near you',
      body: 'Open Advo360 to see it.',
    });
    expect(await pushNearby(NOON)).toEqual({ notified: 0, pushed: 0 });
    // a second request within 2 hours: no second push to the same advocate
    await post(await person(app, 'client'));
    expect(await pushNearby(NOON)).toEqual({ notified: 1, pushed: 0 });
    // `other` fits every practice area
    await post(await person(app, 'client'), { matterType: 'other' });
    await db
      .updateTable('notifications')
      .set({ created_at: new Date(Date.now() - 3 * 3600_000) })
      .execute();
    expect((await pushNearby(NOON)).pushed).toBe(2);
  });

  it('accepted → one push to the client; expired → one push', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const a = await adv();
    await accept(a, id);
    const got = await bell(c.id, 'open_request.accepted');
    expect(got).toHaveLength(1);
    expect(await bell(c.id, 'consultation.accepted')).toEqual([]);
    await db
      .updateTable('open_requests')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute();
    await runOpenRequestsTick();
    await runOpenRequestsTick();
    expect(await bell(c.id, 'open_request.expired')).toHaveLength(1);
  });
});

describe('purge', () => {
  it('report mode only counts; delete mode removes ended ones after 180 days, leads stay', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const a = await adv();
    await accept(a, id);
    await call(app, c.token).post(`${R}/${id}/close`, { reason: 'other' });
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.open_requests')!;
    expect(await job.run('report')).toEqual({ wouldDelete: 0 });
    await db
      .updateTable('open_requests')
      .set({ ended_at: new Date(Date.now() - 181 * 86400_000) })
      .execute();
    expect(await job.run('report')).toEqual({ wouldDelete: 1 });
    expect(await db.selectFrom('open_requests').select('id').execute()).toHaveLength(1);
    expect(await job.run('delete')).toEqual({ deleted: 1 });
    expect(await db.selectFrom('open_request_advocates').select('request_id').execute()).toEqual(
      [],
    );
    const leads = await db.selectFrom('leads').select('open_request_id').execute();
    expect(leads).toEqual([{ open_request_id: id }]);
    expect(await db.selectFrom('credit_ledger').select('id').execute()).toHaveLength(3);
  });
});

import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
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
import { hasContactDetails } from '../../lib/contactDetails.js';
import { runOpenRequestsTick } from './open-requests.jobs.js';
import { balanceOf, moveCredits } from '../credits/credits.service.js';

const app = createApp();
beforeEach(resetState);

const R = '/v1/open-requests';
const body = (over: object = {}) => ({
  matterType: 'family',
  description: 'Need help with a custody matter for my two children.',
  areaText: 'Kothrud, Pune',
  urgency: 'this_week',
  preferredMode: 'in_person',
  ...northKm(1.3),
  ...over,
});
const give = (id: string, n: number) =>
  db
    .transaction()
    .execute((trx) =>
      moveCredits(trx, { advocateId: id, delta: n, kind: 'admin_adjust', opKey: randomUUID() }),
    );
async function adv(at: { lat: number; lng: number } | null = PUNE, credits = 5) {
  const a = await responder(app, at);
  if (credits) await give(a.id, credits);
  return a;
}
async function post(c: Person, over: object = {}) {
  const r = await call(app, c.token).post(R, body(over));
  expect(r.status).toBe(201);
  return r.body.id as string;
}
const accept = (a: Person, id: string, credits = 1, key?: string) => {
  const r = request(app).post(`${R}/${id}/accept`).set('Authorization', `Bearer ${a.token}`);
  return (key ? r.set('Idempotency-Key', key) : r).send({ credits });
};
const ledgerSum = async (id: string) =>
  (await db.selectFrom('credit_ledger').select('delta').where('advocate_id', '=', id).execute())
    .map((r) => r.delta)
    .reduce((a, b) => a + b, 0);

describe('contact details in the text', () => {
  it('finds phones, emails and links; dates, amounts and case numbers are fine', () => {
    for (const t of [
      'call 9876543210',
      'call 98765 43210',
      '+91-98765-43210',
      '(022) 2345 6789 0',
      'mail me a.b@gmail.com',
      'see www.example.com',
      'wa.me/919876543210',
      'मेरा नंबर ९८७६५४३२१० है',
    ]) {
      expect(hasContactDetails(t), t).toBe(true);
    }
    for (const t of [
      'Hearing on 12-05-2024 and 13-05-2024 in court',
      'Claim of Rs 5,00,000 under section 138',
      'Case CC/1234/2024, PIN 411038',
      'Married in 2015, separated in 2021',
    ]) {
      expect(hasContactDetails(t), t).toBe(false);
    }
  });
});

describe('client', () => {
  it('posts, lists, reads, edits until the first accept, closes', async () => {
    const c = await person(app, 'client', 'Riya Client');
    const created = await call(app, c.token).post(R, body());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      status: 'open',
      acceptCount: 0,
      maxAccepts: 3,
      urgency: 'this_week',
      advocates: [],
    });
    const hours = (Date.parse(created.body.expiresAt) - Date.now()) / 3600_000;
    expect(Math.round(hours)).toBe(72);
    const id = created.body.id as string;
    // the exact point is never stored: snapped to the 0.01° grid
    const { rows } = await sql<{ lat: number; lng: number }>`
      select ST_Y(location::geometry) as lat, ST_X(location::geometry) as lng
        from open_requests where id = ${id}`.execute(db);
    expect(rows[0]).toEqual({ lat: 18.53, lng: 73.86 });

    const list = await call(app, c.token).get(`${R}/mine?status=active`);
    expect(list.body.items.map((i: { id: string }) => i.id)).toEqual([id]);
    expect((await call(app, c.token).get(`${R}/mine?status=ended`)).body.items).toEqual([]);
    const edited = await call(app, c.token).patch(`${R}/${id}`, { areaText: 'Baner, Pune' });
    expect(edited.body.areaText).toBe('Baner, Pune');

    const a = await adv();
    expect((await accept(a, id)).status).toBe(201);
    const locked = await call(app, c.token).patch(`${R}/${id}`, { areaText: 'Aundh' });
    expect([locked.status, locked.body.error.code]).toEqual([409, 'OPEN_REQUEST_LOCKED']);
    const detail = await call(app, c.token).get(`${R}/mine/${id}`);
    expect(detail.body.advocates).toHaveLength(1);
    expect(detail.body.advocates[0]).toMatchObject({ advocate: { id: a.id } });
    expect(detail.body.advocates[0].chatThreadId).toEqual(expect.any(String));

    const notHis = await call(app, c.token).post(`${R}/${id}/close`, {
      reason: 'found_advocate',
      advocateId: randomUUID(),
    });
    expect([notHis.status, notHis.body.error.code]).toEqual([422, 'ADVOCATE_NOT_IN_REQUEST']);
    const closed = await call(app, c.token).post(`${R}/${id}/close`, {
      reason: 'found_advocate',
      advocateId: a.id,
    });
    expect(closed.body).toMatchObject({
      status: 'closed',
      closedReason: 'found_advocate',
      chosenAdvocateId: a.id,
    });
    expect((await call(app, c.token).post(`${R}/${id}/close`, { reason: 'other' })).status).toBe(
      409,
    );
  });

  it('validation, contact details, limits', async () => {
    const c = await person(app, 'client');
    for (const over of [
      { description: 'too short' },
      { urgency: 'now' },
      { matterType: 'tax' },
      { lat: 51.5, lng: -0.1 },
      { areaText: '' },
      { name: 'x' },
    ]) {
      expect((await call(app, c.token).post(R, body(over))).status, JSON.stringify(over)).toBe(400);
    }
    const phone = await call(app, c.token).post(
      R,
      body({ description: 'Please call me on 98765 43210 about my case today' }),
    );
    expect([phone.status, phone.body.error.code]).toEqual([422, 'CONTACT_IN_TEXT']);
    expect(phone.body.error.details.field).toBe('description');

    await post(c);
    await post(c);
    const third = await call(app, c.token).post(R, body());
    expect([third.status, third.body.error.details.scope]).toEqual([429, 'open']);
    const mine = await call(app, c.token).get(`${R}/mine`);
    await call(app, c.token).post(`${R}/${mine.body.items[0].id}/close`, { reason: 'other' });
    await post(c);
    const day = await call(app, c.token).post(`${R}/${mine.body.items[1].id}/close`, {
      reason: 'other',
    });
    expect(day.status).toBe(200);
    const fourth = await call(app, c.token).post(R, body());
    expect([fourth.status, fourth.body.error.details.scope]).toEqual([429, 'day']);
    expect(fourth.headers['retry-after']).toBeDefined();
  });

  it('two removals by a moderator pause new requests', async () => {
    const c = await person(app, 'client');
    for (let i = 0; i < 2; i++) {
      const id = await post(c);
      await db
        .updateTable('open_requests')
        .set({
          status: 'removed',
          ended_at: new Date(),
          created_at: new Date(Date.now() - 2 * 86400_000),
        })
        .where('id', '=', id)
        .execute();
    }
    const r = await call(app, c.token).post(R, body());
    expect([r.status, r.body.error.code]).toEqual([403, 'OPEN_REQUESTS_PAUSED']);
  });

  it('permissions: advocates can’t use client routes, other clients get 404', async () => {
    const c = await person(app, 'client');
    const other = await person(app, 'client');
    const a = await adv();
    const id = await post(c);
    expect((await call(app, a.token).post(R, body())).status).toBe(403);
    expect((await call(app, a.token).get(`${R}/mine`)).status).toBe(403);
    expect((await call(app, other.token).get(`${R}/mine/${id}`)).status).toBe(404);
    expect((await call(app, other.token).patch(`${R}/${id}`, { areaText: 'X' })).status).toBe(404);
    expect(
      (await call(app, other.token).post(`${R}/${id}/close`, { reason: 'other' })).status,
    ).toBe(404);
    expect((await request(app).get(`${R}/mine`)).status).toBe(401);
    expect((await request(app).post(R).send(body())).status).toBe(401);
  });
});

describe('advocate', () => {
  it('feed, carousel and one request: never the client before accepting', async () => {
    const c = await person(app, 'client', 'Secret Name');
    const id = await post(c);
    const a = await adv();
    const feed = await call(app, a.token).get(`${R}/feed`);
    expect(feed.body.locationNeeded).toBe(false);
    expect(feed.body.items).toHaveLength(1);
    const card = feed.body.items[0];
    expect(card).toMatchObject({ id, distanceKm: 2, myState: 'new', costCredits: 1 });
    expect(Object.keys(card).sort()).toEqual(
      [
        'acceptCount',
        'areaText',
        'costCredits',
        'description',
        'distanceKm',
        'expiresAt',
        'id',
        'matterType',
        'maxAccepts',
        'myState',
        'postedAt',
        'preferredMode',
        'status',
        'urgency',
      ].sort(),
    );
    const home = await call(app, a.token).get(`${R}/home`);
    expect(home.body).toMatchObject({ total: 1, creditBalance: 5, locationNeeded: false });
    const one = await call(app, a.token).get(`${R}/${id}`);
    expect(one.body.myState).toBe('seen');
    const text = JSON.stringify([feed.body, home.body, one.body]);
    expect(text).not.toContain('Secret Name');
    expect(text).not.toContain(c.id);
    expect(text).not.toContain(c.phone);
    expect(text).not.toMatch(/"lat"|"lng"/);

    // without any location: nothing matches
    const far = await adv(null);
    const none = await call(app, far.token).get(`${R}/feed`);
    expect(none.body).toEqual({ items: [], nextCursor: null, locationNeeded: true });
    expect((await call(app, far.token).get(`${R}/${id}`)).status).toBe(404);
  });

  it('filters: practice area, distance, urgency, posted within, sort, cursor', async () => {
    const c1 = await person(app, 'client');
    const c2 = await person(app, 'client');
    const near = await post(c1, { matterType: 'criminal', urgency: 'today', ...northKm(1) });
    const mid = await post(c1, { ...northKm(4) });
    const far = await post(c2, { ...northKm(20) });
    const a = await adv();
    const ids = async (q: string) =>
      (await call(app, a.token).get(`${R}/feed?${q}`)).body.items.map((i: { id: string }) => i.id);
    expect(await ids('radiusKm=2')).toEqual([near]);
    expect(await ids('radiusKm=5')).toEqual([mid, near]);
    expect(await ids('radiusKm=25')).toEqual([far, mid, near]);
    expect(await ids('radiusKm=25&sort=distance')).toEqual([near, mid, far]);
    expect(await ids('radiusKm=25&matterType=criminal,civil')).toEqual([near]);
    expect(await ids('radiusKm=25&urgency=today')).toEqual([near]);
    await db
      .updateTable('open_requests')
      .set({ created_at: new Date(Date.now() - 2 * 86400_000) })
      .where('id', '=', far)
      .execute();
    expect(await ids('radiusKm=25&postedWithin=24h')).toEqual([mid, near]);
    const p1 = await call(app, a.token).get(`${R}/feed?radiusKm=25&sort=distance&limit=2`);
    const p2 = await call(app, a.token).get(
      `${R}/feed?radiusKm=25&sort=distance&limit=2&cursor=${encodeURIComponent(p1.body.nextCursor)}`,
    );
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([far]);
    for (const q of ['radiusKm=3', 'matterType=tax', 'sort=price', 'hidden=yes', 'cursor=x']) {
      expect((await call(app, a.token).get(`${R}/feed?${q}`)).status, q).toBe(400);
    }
  });

  it('hide → only under hidden, can still accept; dismiss → gone for good', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const [a1, a2] = [await adv(), await adv()];
    expect((await call(app, a1.token).post(`${R}/${id}/hide`)).body.myState).toBe('hidden');
    expect((await call(app, a1.token).post(`${R}/${id}/hide`)).status).toBe(200);
    expect((await call(app, a1.token).get(`${R}/feed`)).body.items).toEqual([]);
    expect((await call(app, a1.token).get(`${R}/home`)).body.total).toBe(0);
    const hidden = await call(app, a1.token).get(`${R}/feed?hidden=true`);
    expect(hidden.body.items.map((i: { id: string }) => i.id)).toEqual([id]);
    expect((await call(app, a1.token).del(`${R}/${id}/hide`)).body.myState).toBe('seen');
    await call(app, a1.token).post(`${R}/${id}/hide`);
    expect((await accept(a1, id)).status).toBe(201);
    expect((await call(app, a1.token).post(`${R}/${id}/hide`)).status).toBe(409);

    expect((await call(app, a2.token).post(`${R}/${id}/dismiss`)).status).toBe(204);
    expect((await call(app, a2.token).post(`${R}/${id}/dismiss`)).status).toBe(204);
    expect((await call(app, a2.token).get(`${R}/${id}`)).status).toBe(404);
    expect((await call(app, a2.token).get(`${R}/feed`)).body.items).toEqual([]);
    expect((await call(app, a2.token).post(`${R}/${id}/hide`)).status).toBe(404);
    expect((await accept(a2, id)).status).toBe(404);
    expect(await balanceOf(db, a2.id)).toBe(5);
  });

  it('accept: one charge, unlock, lead, accepted consultation, chat; repeat is free', async () => {
    const c = await person(app, 'client', 'Riya Client');
    const id = await post(c);
    const a = await adv();
    const key = randomUUID();
    const first = await accept(a, id, 1, key);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      id,
      myState: 'accepted',
      creditsPaid: 1,
      refundedAt: null,
      client: { id: c.id, name: 'Riya Client' },
    });
    expect(JSON.stringify(first.body)).not.toContain(c.phone);
    expect(await balanceOf(db, a.id)).toBe(4);
    expect((await accept(a, id, 1, key)).headers['idempotent-replayed']).toBe('true');
    const again = await accept(a, id, 1);
    expect([again.status, again.body.creditsPaid]).toEqual([200, 1]);
    expect(await balanceOf(db, a.id)).toBe(4);
    expect(await ledgerSum(a.id)).toBe(4);

    const consultation = await db
      .selectFrom('consultation_requests')
      .selectAll()
      .where('open_request_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(consultation).toMatchObject({ status: 'accepted', advocate_id: a.id, client_id: c.id });
    expect(consultation.chat_thread_id).toBe(first.body.chatThreadId);
    const lead = await call(app, a.token).get(`/v1/leads/${first.body.leadId}`);
    expect(lead.body).toMatchObject({
      source: 'client_app',
      openRequestId: id,
      stage: 'contacted',
      phone: null,
      email: null,
      area: 'Kothrud, Pune',
    });
    const fromOpen = await call(app, a.token).get('/v1/leads?origin=open_request');
    expect(fromOpen.body.items).toHaveLength(1);
    expect((await call(app, a.token).get('/v1/leads?origin=direct')).body.items).toEqual([]);
    const accepted = await call(app, a.token).get(`${R}/accepted`);
    expect(accepted.body.items.map((i: { id: string }) => i.id)).toEqual([id]);

    // the client chats with the advocate in that thread
    const sent = await call(app, c.token).post(`/v1/chats/${first.body.chatThreadId}/messages`, {
      kind: 'text',
      body: 'Hello',
      clientMsgId: randomUUID(),
    });
    expect(sent.status).toBe(201);
    // the accept does not use the client's own daily consultation limit
    const own = await call(app, c.token).get('/v1/consultations?status=all');
    expect(own.body.items).toHaveLength(1);
  });

  it('parallel accepts: never more than 3, never overspent, the late ones not charged', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const advs = await Promise.all(Array.from({ length: 6 }, () => adv()));
    const out = await Promise.all(advs.map((a) => accept(a, id)));
    expect(out.filter((r) => r.status === 201)).toHaveLength(3);
    const late = out.filter((r) => r.status !== 201);
    expect(late.map((r) => [r.status, r.body.error.code])).toEqual(
      Array(3).fill([409, 'OPEN_REQUEST_FULL']),
    );
    const balances = await Promise.all(advs.map((a) => balanceOf(db, a.id)));
    expect(balances.sort()).toEqual([4, 4, 4, 5, 5, 5]);
    for (const a of advs) expect(await ledgerSum(a.id)).toBe(await balanceOf(db, a.id));
    const r = await db
      .selectFrom('open_requests')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect([r.status, r.accept_count]).toEqual(['full', 3]);
    // full: gone from every other list
    const seventh = await adv();
    expect((await call(app, seventh.token).get(`${R}/feed`)).body.items).toEqual([]);
    const tooLate = await accept(seventh, id);
    expect([tooLate.status, tooLate.body.error.code]).toEqual([409, 'OPEN_REQUEST_FULL']);
    expect(await balanceOf(db, seventh.id)).toBe(5);
    expect((await call(app, c.token).get(`${R}/mine/${id}`)).body.advocates).toHaveLength(3);
  });

  it('one advocate retrying in parallel is charged once', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const a = await adv();
    const out = await Promise.all(Array.from({ length: 5 }, () => accept(a, id)));
    expect(out.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(await balanceOf(db, a.id)).toBe(4);
    expect(await ledgerSum(a.id)).toBe(4);
  });

  it('accept errors: no credits, price changed, already in contact, ended, blocked', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const poor = await adv(PUNE, 0);
    const r1 = await accept(poor, id);
    expect([r1.status, r1.body.error.code, r1.body.error.details]).toEqual([
      409,
      'CREDITS_INSUFFICIENT',
      { needed: 1, balance: 0 },
    ]);
    const a = await adv();
    const r2 = await accept(a, id, 2);
    expect([r2.status, r2.body.error.code, r2.body.error.details]).toEqual([
      409,
      'PRICE_CHANGED',
      { costCredits: 1 },
    ]);
    expect((await call(app, a.token).post(`${R}/${id}/accept`, { credits: -1 })).status).toBe(400);

    const talking = await adv();
    const direct = await call(app, c.token).post('/v1/consultations', {
      advocateId: talking.id,
      matterType: 'family',
      description: 'A direct request first',
      preferredMode: 'call',
    });
    expect(direct.status).toBe(201);
    expect((await call(app, talking.token).get(`${R}/${id}`)).status).toBe(404);
    const r3 = await accept(talking, id);
    expect([r3.status, r3.body.error.code]).toEqual([409, 'ALREADY_IN_CONTACT']);

    const blocked = await adv();
    await call(app, c.token).post(`/v1/users/${blocked.id}/block`);
    expect((await call(app, blocked.token).get(`${R}/feed`)).body.items).toEqual([]);
    expect((await accept(blocked, id)).status).toBe(404);

    await call(app, c.token).post(`${R}/${id}/close`, { reason: 'not_needed' });
    const r4 = await accept(a, id);
    expect([r4.status, r4.body.error.code]).toEqual([409, 'OPEN_REQUEST_STATE_CONFLICT']);
    expect((await accept(a, randomUUID())).status).toBe(404);
    for (const p of [poor, a, talking, blocked]) {
      expect(await ledgerSum(p.id)).toBe(await balanceOf(db, p.id));
    }
    expect(await balanceOf(db, a.id)).toBe(5);
  });

  it('expiry: lazy at once, the job closes it, the accepted advocate keeps the chat', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const a = await adv();
    const b = await adv();
    await accept(a, id);
    await db
      .updateTable('open_requests')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('id', '=', id)
      .execute();
    expect((await call(app, c.token).get(`${R}/mine/${id}`)).body.status).toBe('expired');
    expect((await call(app, b.token).get(`${R}/feed`)).body.items).toEqual([]);
    const late = await accept(b, id);
    expect([late.status, late.body.error.details.status]).toEqual([409, 'expired']);
    expect(await runOpenRequestsTick()).toMatchObject({ expired: 1 });
    expect(await runOpenRequestsTick()).toMatchObject({ expired: 0 });
    const mine = await call(app, a.token).get(`${R}/${id}`);
    expect(mine.body).toMatchObject({ status: 'expired', myState: 'accepted' });
    expect(mine.body.chatThreadId).toEqual(expect.any(String));
  });

  it('permissions: verified advocates only; clients 403', async () => {
    const c = await person(app, 'client');
    const id = await post(c);
    const pending = await responder(app, PUNE, { status: 'pending' });
    for (const [method, path] of [
      ['get', `${R}/feed`],
      ['get', `${R}/home`],
      ['get', `${R}/accepted`],
      ['get', `${R}/${id}`],
      ['post', `${R}/${id}/hide`],
      ['post', `${R}/${id}/dismiss`],
      ['post', `${R}/${id}/accept`],
    ] as const) {
      const send = (token?: string) => {
        const r = request(app)[method](path);
        return (token ? r.set('Authorization', `Bearer ${token}`) : r).send({ credits: 1 });
      };
      expect((await send()).status, path).toBe(401);
      expect((await send(c.token)).status, path).toBe(403);
      const p = await send(pending.token);
      expect([p.status, p.body.error.code], path).toEqual([403, 'ADVOCATE_NOT_VERIFIED']);
    }
  });
});

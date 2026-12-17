import { sql } from 'kysely';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { consultationsTick } from '../../jobs/runner.js';
import { allowedActions, CONSULTATION_LIMITS } from './consultations.service.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
});

// --- helpers ----------------------------------------------------------------------------------
const api = (token: string) => ({
  get: (path: string) => request(app).get(path).set(bearer(token)),
  post: (path: string, body?: object, headers: Record<string, string> = {}) =>
    request(app)
      .post(path)
      .set({ ...bearer(token), ...headers })
      .send(body ?? {}),
});
type Api = ReturnType<typeof api>;

async function client(name = 'Client Person') {
  const p = await person(app, 'client', name);
  return { id: p.id, api: api(p.token) };
}
async function advocate(name = 'Adv Person', verified = true) {
  const p = await person(app, 'advocate', name);
  if (verified) await setAdvocateStatus(p.id, 'verified');
  return { id: p.id, api: api(p.token) };
}

const inDays = (d: number) => new Date(Date.now() + d * 24 * 3600_000).toISOString();
const ID = '0193c4a2-1111-7000-8000-000000000001';

const requestBody = (advocateId: string, extra: object = {}) => ({
  advocateId,
  matterType: 'property',
  description: 'Boundary dispute with my neighbour about the wall.',
  preferredMode: 'call',
  ...extra,
});

async function ask(c: Api, advocateId: string, extra: object = {}) {
  const res = await c.post('/v1/consultations', requestBody(advocateId, extra));
  if (res.status !== 201) throw new Error(`request ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as { id: string; status: string };
}

const leadOf = (consultationId: string) =>
  db
    .selectFrom('leads')
    .selectAll()
    .where('consultation_request_id', '=', consultationId)
    .executeTakeFirstOrThrow();

const activities = (leadId: string) =>
  db
    .selectFrom('lead_activities')
    .select(['kind', 'text', 'data'])
    .where('lead_id', '=', leadId)
    .orderBy('at')
    .orderBy('id')
    .execute();

const bell = (userId: string) =>
  db
    .selectFrom('notifications')
    .select(['type', 'title', 'body', 'data', 'deep_link'])
    .where('user_id', '=', userId)
    .orderBy('created_at')
    .execute();

async function pushTitles(userId: string) {
  return db
    .selectFrom('notification_deliveries as d')
    .innerJoin('notifications as n', 'n.id', 'd.notification_id')
    .select(['n.type', 'd.title', 'd.body', 'd.channel'])
    .where('n.user_id', '=', userId)
    .execute();
}

const slot = { startsAt: inDays(2), durationMin: 30, mode: 'call' };

/** Moves a request's expiry (and created time) into the past. */
async function age(id: string, hours: number) {
  await db
    .updateTable('consultation_requests')
    .set({
      expires_at: sql<Date>`now() - interval '1 minute'`,
      created_at: sql<Date>`now() - make_interval(hours => ${hours})`,
    })
    .where('id', '=', id)
    .execute();
}

// --- access ------------------------------------------------------------------------------------
describe('access', () => {
  it('401 without a token on every route', async () => {
    const calls = [
      request(app).get('/v1/consultations'),
      request(app).post('/v1/consultations').send({}),
      request(app).get(`/v1/consultations/${ID}`),
      ...['accept', 'propose', 'decline', 'confirm', 'withdraw'].map((a) =>
        request(app).post(`/v1/consultations/${ID}/${a}`).send({}),
      ),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(401);
  });

  it('403 for the wrong role', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    // an advocate can't request; a client can't accept / propose / decline
    expect((await a.api.post('/v1/consultations', requestBody(a.id))).status).toBe(403);
    for (const act of ['accept', 'decline']) {
      expect((await c.api.post(`/v1/consultations/${r.id}/${act}`, {})).status).toBe(403);
    }
    expect((await c.api.post(`/v1/consultations/${r.id}/propose`, slot)).status).toBe(403);
    // an advocate can't confirm / withdraw
    expect((await a.api.post(`/v1/consultations/${r.id}/confirm`, {})).status).toBe(403);
    expect((await a.api.post(`/v1/consultations/${r.id}/withdraw`, {})).status).toBe(403);
  });

  it('403 ADVOCATE_NOT_VERIFIED for advocate actions by an unverified advocate', async () => {
    const u = await advocate('Pending', false);
    const res = await u.api.post(`/v1/consultations/${ID}/accept`, {});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
  });

  it("404 on another user's request, on every route", async () => {
    const a = await advocate('Owner');
    const b = await advocate('Other');
    const c = await client();
    const c2 = await client('Other Client');
    const r = await ask(c.api, a.id);
    const calls = [
      b.api.get(`/v1/consultations/${r.id}`),
      b.api.post(`/v1/consultations/${r.id}/accept`, {}),
      b.api.post(`/v1/consultations/${r.id}/propose`, slot),
      b.api.post(`/v1/consultations/${r.id}/decline`, {}),
      c2.api.get(`/v1/consultations/${r.id}`),
      c2.api.post(`/v1/consultations/${r.id}/confirm`, {}),
      c2.api.post(`/v1/consultations/${r.id}/withdraw`, {}),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect((await b.api.get('/v1/consultations?status=all')).body.items).toEqual([]);
    expect((await c2.api.get('/v1/consultations?status=all')).body.items).toEqual([]);
    // still pending: nothing changed
    expect((await c.api.get(`/v1/consultations/${r.id}`)).body.status).toBe('pending');
  });

  it('blocked either way → 404 everywhere and hidden from lists', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    await db.insertInto('blocks').values({ blocker_id: a.id, blocked_id: c.id }).execute();
    expect((await c.api.get(`/v1/consultations/${r.id}`)).status).toBe(404);
    expect((await a.api.get(`/v1/consultations/${r.id}`)).status).toBe(404);
    expect((await a.api.post(`/v1/consultations/${r.id}/accept`, {})).status).toBe(404);
    expect((await c.api.post(`/v1/consultations/${r.id}/withdraw`, {})).status).toBe(404);
    expect((await a.api.get('/v1/consultations')).body.items).toEqual([]);
    expect((await c.api.get('/v1/consultations')).body.items).toEqual([]);
  });
});

// --- create --------------------------------------------------------------------------------------
describe('create', () => {
  it('creates a pending request and its client_app lead (no phone, no email), pushes the advocate', async () => {
    const a = await advocate('Adv Rohit');
    const c = await client('Rahul Gaikwad');
    const res = await c.api.post(
      '/v1/consultations',
      requestBody(a.id, { preferredAt: inDays(3), lat: 18.52, lng: 73.86 }),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'pending',
      matterType: 'property',
      preferredMode: 'call',
      client: { id: c.id, name: 'Rahul Gaikwad', photoUrl: null },
      advocate: { id: a.id, name: 'Adv Rohit' },
      chatThreadId: null,
      leadId: null,
      videoAvailable: false,
      startsAt: null,
      endedAt: null,
    });
    const expires = Date.parse(res.body.expiresAt) - Date.parse(res.body.createdAt);
    expect(Math.round(expires / 3600_000)).toBe(72);

    const lead = await leadOf(res.body.id);
    expect(lead).toMatchObject({
      advocate_id: a.id,
      name: 'Rahul Gaikwad',
      phone_e164: null,
      email: null,
      matter_type: 'property',
      source: 'client_app',
      stage: 'new',
      client_user_id: c.id,
      enquiry: 'Boundary dispute with my neighbour about the wall.',
    });
    expect(await activities(lead.id)).toEqual([
      { kind: 'created', text: null, data: { source: 'client_app', consultationId: res.body.id } },
    ]);

    // the advocate sees it with its lead id
    const mine = await a.api.get(`/v1/consultations/${res.body.id}`);
    expect(mine.body.leadId).toBe(lead.id);

    // only consultation.new (no lead.new), ids only, deep link to the request
    const rows = await bell(a.id);
    expect(rows).toEqual([
      {
        type: 'consultation.new',
        title: 'New consultation request',
        body: null,
        data: { consultationId: res.body.id, leadId: lead.id },
        deep_link: `advo360://consultations/${res.body.id}`,
      },
    ]);
    const pushes = await pushTitles(a.id);
    expect(pushes.length).toBeGreaterThan(0);
    for (const p of pushes) {
      expect(p).toMatchObject({
        title: 'New consultation request',
        body: 'Open Advo360 to reply.',
      });
      expect(JSON.stringify(p)).not.toContain('Rahul');
      expect(JSON.stringify(p)).not.toContain('Boundary');
    }
    // the badge counts
    const me = await a.api.get('/v1/me');
    expect(me.body.counts).toMatchObject({ clientRequests: 1, newLeads: 1 });
  });

  it('validation errors name the fields', async () => {
    const c = await client();
    const res = await c.api.post('/v1/consultations', {
      advocateId: 'nope',
      matterType: 'space',
      description: 'short',
      preferredMode: 'telepathy',
      preferredAt: '2000-01-01T00:00:00Z',
      lat: 18.5,
      extra: 1,
    });
    expect(res.status).toBe(400);
    const paths = res.body.error.details.fields.map((f: { path: string }) => f.path).sort();
    expect(paths).toEqual(
      expect.arrayContaining([
        'advocateId',
        'matterType',
        'description',
        'preferredMode',
        'preferredAt',
        'extra',
      ]),
    );
  });

  it('only a listed advocate: unverified, suspended, deleted, blocked or a client → 404', async () => {
    const c = await client();
    const pending = await advocate('Pending', false);
    const suspended = await advocate('Suspended');
    await db
      .updateTable('users')
      .set({ status: 'suspended' })
      .where('id', '=', suspended.id)
      .execute();
    const leaving = await advocate('Leaving');
    await db
      .updateTable('users')
      .set({ deletion_requested_at: new Date() })
      .where('id', '=', leaving.id)
      .execute();
    const blocker = await advocate('Blocker');
    await db.insertInto('blocks').values({ blocker_id: blocker.id, blocked_id: c.id }).execute();
    const blocked = await advocate('Blocked');
    await db.insertInto('blocks').values({ blocker_id: c.id, blocked_id: blocked.id }).execute();
    const other = await client('Other Client');
    for (const id of [pending.id, suspended.id, leaving.id, blocker.id, blocked.id, other.id, ID]) {
      const res = await c.api.post('/v1/consultations', requestBody(id));
      expect(res.status, id).toBe(404);
    }
    expect(await db.selectFrom('consultation_requests').selectAll().execute()).toEqual([]);
    expect(await db.selectFrom('leads').selectAll().execute()).toEqual([]);
  });

  it('an unavailable advocate can still be asked', async () => {
    const a = await advocate();
    await db
      .updateTable('advocate_profiles')
      .set({ available: false })
      .where('user_id', '=', a.id)
      .execute();
    const c = await client();
    expect((await c.api.post('/v1/consultations', requestBody(a.id))).status).toBe(201);
  });

  it('Idempotency-Key: the same key returns the same request, once', async () => {
    const a = await advocate();
    const c = await client();
    const key = { 'Idempotency-Key': 'consult-key-0001' };
    const r1 = await c.api.post('/v1/consultations', requestBody(a.id), key);
    const r2 = await c.api.post('/v1/consultations', requestBody(a.id), key);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.body.id).toBe(r1.body.id);
    expect(await db.selectFrom('consultation_requests').selectAll().execute()).toHaveLength(1);
    expect(await db.selectFrom('leads').selectAll().execute()).toHaveLength(1);
    expect(await bell(a.id)).toHaveLength(1);
  });

  it('the lead is created in the same transaction: a lead failure rolls back the request', async () => {
    const a = await advocate();
    const c = await client();
    await sql`
      create or replace function test_fail_lead() returns trigger language plpgsql as
      $$ begin raise exception 'lead insert failed (test)'; end $$`.execute(db);
    await sql`create trigger test_fail_lead before insert on leads
      for each row execute function test_fail_lead()`.execute(db);
    try {
      const res = await c.api.post('/v1/consultations', requestBody(a.id));
      expect(res.status).toBe(500);
    } finally {
      await sql`drop trigger if exists test_fail_lead on leads`.execute(db);
      await sql`drop function if exists test_fail_lead()`.execute(db);
    }
    expect(await db.selectFrom('consultation_requests').selectAll().execute()).toEqual([]);
    expect(await db.selectFrom('leads').selectAll().execute()).toEqual([]);
    expect(await bell(a.id)).toEqual([]);
  });
});

// --- limits ----------------------------------------------------------------------------------
describe('limits', () => {
  it('one open request per advocate → 409 CONSULTATION_ALREADY_OPEN', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    const res = await c.api.post('/v1/consultations', requestBody(a.id));
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'CONSULTATION_ALREADY_OPEN',
      details: { consultation: { id: r.id, status: 'pending' } },
    });
    // also while proposed
    await a.api.post(`/v1/consultations/${r.id}/propose`, slot);
    const again = await c.api.post('/v1/consultations', requestBody(a.id));
    expect(again.body.error.details.consultation.status).toBe('proposed');
    // after it ends, a new one is fine
    await c.api.post(`/v1/consultations/${r.id}/withdraw`, {});
    expect((await c.api.post('/v1/consultations', requestBody(a.id))).status).toBe(201);
  });

  it(`at most ${CONSULTATION_LIMITS.maxOpen} open requests → 429 CONSULTATION_LIMIT_REACHED`, async () => {
    const c = await client();
    const advocates = [];
    for (let i = 0; i < 6; i++) advocates.push(await advocate(`Adv ${i}`));
    for (let i = 0; i < 5; i++) await ask(c.api, advocates[i]!.id);
    const res = await c.api.post('/v1/consultations', requestBody(advocates[5]!.id));
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'CONSULTATION_LIMIT_REACHED',
      details: { scope: 'open', limit: 5 },
    });
    // withdrawing one frees a slot
    const [first] = (await c.api.get('/v1/consultations')).body.items;
    await c.api.post(`/v1/consultations/${first.id}/withdraw`, {});
    expect((await c.api.post('/v1/consultations', requestBody(advocates[5]!.id))).status).toBe(201);
  });

  it(`at most ${CONSULTATION_LIMITS.maxPerDay} new requests in 24 h → 429 with Retry-After`, async () => {
    const c = await client();
    const advocates = [];
    for (let i = 0; i < 11; i++) advocates.push(await advocate(`Adv ${i}`));
    for (let i = 0; i < 10; i++) {
      const r = await ask(c.api, advocates[i]!.id);
      await c.api.post(`/v1/consultations/${r.id}/withdraw`, {}); // keep the open count low
    }
    const res = await c.api.post('/v1/consultations', requestBody(advocates[10]!.id));
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'CONSULTATION_LIMIT_REACHED',
      details: { scope: 'day', limit: 10 },
    });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // older than 24 h no longer counts
    await db
      .updateTable('consultation_requests')
      .set({ created_at: sql<Date>`now() - interval '25 hours'` })
      .execute();
    expect((await c.api.post('/v1/consultations', requestBody(advocates[10]!.id))).status).toBe(
      201,
    );
  });

  it('7 days after a decline by the same advocate → 429 CONSULTATION_COOLDOWN', async () => {
    const a = await advocate();
    const b = await advocate('Another');
    const c = await client();
    const r = await ask(c.api, a.id);
    await a.api.post(`/v1/consultations/${r.id}/decline`, { reason: 'Busy this month' });
    const res = await c.api.post('/v1/consultations', requestBody(a.id));
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({ code: 'CONSULTATION_COOLDOWN', details: { days: 7 } });
    expect(Date.parse(res.body.error.details.retryAt)).toBeGreaterThan(Date.now() + 6 * 86400_000);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(6 * 86400);
    // another advocate is fine
    expect((await c.api.post('/v1/consultations', requestBody(b.id))).status).toBe(201);
    // after 7 days the same advocate is fine again
    await db
      .updateTable('consultation_requests')
      .set({ responded_at: sql<Date>`now() - interval '8 days'` })
      .where('id', '=', r.id)
      .execute();
    expect((await c.api.post('/v1/consultations', requestBody(a.id))).status).toBe(201);
  });
});

// --- transitions -------------------------------------------------------------------------------
describe('transitions', () => {
  it('allowed actions table', () => {
    expect(allowedActions('pending', 'advocate')).toEqual(['accept', 'propose', 'decline']);
    expect(allowedActions('pending', 'client')).toEqual(['withdraw']);
    expect(allowedActions('proposed', 'advocate')).toEqual(['propose']);
    expect(allowedActions('proposed', 'client')).toEqual(['confirm', 'withdraw']);
    // 15b: a booked (accepted) consultation
    expect(allowedActions('accepted', 'advocate')).toEqual([
      'reschedule',
      'reschedule_confirm',
      'reschedule_reject',
      'cancel',
      'complete',
      'no_show',
    ]);
    expect(allowedActions('accepted', 'client')).toEqual([
      'reschedule',
      'reschedule_confirm',
      'reschedule_reject',
      'cancel',
    ]);
    for (const s of ['declined', 'withdrawn', 'expired'] as const) {
      expect(allowedActions(s, 'advocate')).toEqual([]);
      expect(allowedActions(s, 'client')).toEqual([]);
    }
  });

  it('accept with no time: accepted, lead new → contacted, client pushed', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    const res = await a.api.post(`/v1/consultations/${r.id}/accept`, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'accepted', startsAt: null, expiresAt: null });
    expect(res.body.respondedAt).not.toBeNull();
    const lead = await leadOf(r.id);
    expect(lead.stage).toBe('contacted');
    expect((await activities(lead.id)).at(-1)).toMatchObject({
      kind: 'stage_changed',
      data: { from: 'new', to: 'contacted', by: 'consultation_accepted', consultationId: r.id },
    });
    expect(await bell(c.id)).toEqual([
      {
        type: 'consultation.accepted',
        title: 'Your consultation was accepted',
        body: null,
        data: { consultationId: r.id },
        deep_link: `advo360://consultations/${r.id}`,
      },
    ]);
    expect((await a.api.get('/v1/me')).body.counts.clientRequests).toBe(0);
  });

  it('accept with a time: booked, lead → consultation with a diary appointment', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    const res = await a.api.post(`/v1/consultations/${r.id}/accept`, {
      ...slot,
      mode: 'in_person',
      place: 'Chamber 4, Shivajinagar',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'accepted',
      startsAt: slot.startsAt,
      durationMin: 30,
      mode: 'in_person',
      place: 'Chamber 4, Shivajinagar',
    });
    const lead = await leadOf(r.id);
    expect(lead.stage).toBe('consultation');
    expect(new Date(lead.consultation_at!).toISOString()).toBe(slot.startsAt);
    expect(lead.consultation_mode).toBe('in_person');
    const event = await db
      .selectFrom('diary_events')
      .selectAll()
      .where('id', '=', lead.diary_event_id!)
      .executeTakeFirstOrThrow();
    expect(event).toMatchObject({ kind: 'appointment', advocate_id: a.id, duration_min: 30 });
    expect((await activities(lead.id)).at(-1)).toMatchObject({ kind: 'consultation_booked' });
  });

  it('accept with a partial time → 400', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    const res = await a.api.post(`/v1/consultations/${r.id}/accept`, { startsAt: inDays(1) });
    expect(res.status).toBe(400);
    const res2 = await a.api.post(`/v1/consultations/${r.id}/accept`, { mode: 'call' });
    expect(res2.status).toBe(400);
  });

  it('propose → client confirms → accepted; lead contacted then consultation', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    const p = await a.api.post(`/v1/consultations/${r.id}/propose`, slot);
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ status: 'proposed', startsAt: slot.startsAt, mode: 'call' });
    // expiry = 72 h from now (the time is 2 days away, so 72 h is later → the start time wins)
    expect(p.body.expiresAt).toBe(slot.startsAt);
    expect((await leadOf(r.id)).stage).toBe('contacted');

    // propose again: a new time
    const later = inDays(5);
    const p2 = await a.api.post(`/v1/consultations/${r.id}/propose`, { ...slot, startsAt: later });
    expect(p2.body.startsAt).toBe(later);
    expect(Date.parse(p2.body.expiresAt)).toBeLessThan(Date.parse(later));

    const conf = await c.api.post(`/v1/consultations/${r.id}/confirm`, {});
    expect(conf.status).toBe(200);
    expect(conf.body).toMatchObject({ status: 'accepted', startsAt: later, expiresAt: null });
    const lead = await leadOf(r.id);
    expect(lead.stage).toBe('consultation');
    expect(new Date(lead.consultation_at!).toISOString()).toBe(later);
    expect(lead.diary_event_id).not.toBeNull();

    // confirm again: unchanged, 200
    const again = await c.api.post(`/v1/consultations/${r.id}/confirm`, {});
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('accepted');

    expect((await bell(c.id)).map((n) => n.type)).toEqual([
      'consultation.proposed',
      'consultation.proposed',
    ]);
    const adv = await bell(a.id);
    expect(adv.map((n) => n.type)).toEqual(['consultation.new', 'consultation.confirmed']);
    expect(adv[1]).toMatchObject({
      title: 'Consultation confirmed',
      data: { consultationId: r.id, leadId: lead.id },
      deep_link: `advo360://consultations/${r.id}`,
    });
  });

  it('decline: declined, lead closed (not_a_fit), reason to the client app but not the push', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    const res = await a.api.post(`/v1/consultations/${r.id}/decline`, { reason: 'Not my field' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'declined', endedBy: 'advocate', expiresAt: null });
    expect(res.body.endedAt).not.toBeNull();
    expect((await c.api.get(`/v1/consultations/${r.id}`)).body.declineReason).toBe('Not my field');
    const lead = await leadOf(r.id);
    expect(lead).toMatchObject({ stage: 'closed', closed_reason: 'not_a_fit' });
    expect((await activities(lead.id)).at(-1)).toMatchObject({
      kind: 'closed',
      data: { from: 'new', reason: 'not_a_fit', by: 'consultation_declined' },
    });
    const rows = await bell(c.id);
    expect(rows.map((n) => n.type)).toEqual(['consultation.declined']);
    expect(JSON.stringify(rows)).not.toContain('Not my field');
  });

  it('withdraw (pending and proposed): lead closed (lost), no push', async () => {
    const a = await advocate();
    const c = await client();
    const r1 = await ask(c.api, a.id);
    const w1 = await c.api.post(`/v1/consultations/${r1.id}/withdraw`, { reason: 'Found help' });
    expect(w1.status).toBe(200);
    expect(w1.body).toMatchObject({
      status: 'withdrawn',
      endedBy: 'client',
      endReason: 'Found help',
    });
    const lead1 = await leadOf(r1.id);
    expect(lead1).toMatchObject({ stage: 'closed', closed_reason: 'lost' });
    expect((await activities(lead1.id)).at(-1)).toMatchObject({
      kind: 'closed',
      text: 'Client withdrew',
      data: { reason: 'lost', by: 'consultation_withdrawn' },
    });

    const r2 = await ask(c.api, a.id);
    await a.api.post(`/v1/consultations/${r2.id}/propose`, slot);
    expect((await c.api.post(`/v1/consultations/${r2.id}/withdraw`, {})).body.status).toBe(
      'withdrawn',
    );
    expect((await leadOf(r2.id)).stage).toBe('closed');
    // the advocate got only the two consultation.new
    expect((await bell(a.id)).map((n) => n.type)).toEqual(['consultation.new', 'consultation.new']);
  });

  it('every blocked transition → 409 CONSULTATION_STATE_CONFLICT with allowed[]', async () => {
    const a = await advocate();
    const c = await client();
    const conflict = async (res: request.Response, status: string) => {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CONSULTATION_STATE_CONFLICT');
      expect(res.body.error.details.status).toBe(status);
      expect(Array.isArray(res.body.error.details.allowed)).toBe(true);
    };
    const advocateActs = (id: string) => [
      a.api.post(`/v1/consultations/${id}/accept`, {}),
      a.api.post(`/v1/consultations/${id}/propose`, slot),
      a.api.post(`/v1/consultations/${id}/decline`, {}),
    ];

    // pending: confirm is not allowed
    const pending = await ask(c.api, a.id);
    await conflict(await c.api.post(`/v1/consultations/${pending.id}/confirm`, {}), 'pending');
    const pendingErr = await c.api.post(`/v1/consultations/${pending.id}/confirm`, {});
    expect(pendingErr.body.error.details.allowed).toEqual(['withdraw']);

    // proposed: accept + decline not allowed
    await a.api.post(`/v1/consultations/${pending.id}/propose`, slot);
    await conflict(await a.api.post(`/v1/consultations/${pending.id}/accept`, {}), 'proposed');
    await conflict(await a.api.post(`/v1/consultations/${pending.id}/decline`, {}), 'proposed');

    // accepted: everything but a repeat confirm
    await c.api.post(`/v1/consultations/${pending.id}/confirm`, {});
    for (const res of await Promise.all(advocateActs(pending.id))) await conflict(res, 'accepted');
    await conflict(await c.api.post(`/v1/consultations/${pending.id}/withdraw`, {}), 'accepted');

    // declined
    const d = await ask(c.api, a.id);
    await a.api.post(`/v1/consultations/${d.id}/decline`, {});
    for (const res of await Promise.all(advocateActs(d.id))) await conflict(res, 'declined');
    await conflict(await c.api.post(`/v1/consultations/${d.id}/confirm`, {}), 'declined');
    await conflict(await c.api.post(`/v1/consultations/${d.id}/withdraw`, {}), 'declined');

    // withdrawn
    const b = await advocate('Second');
    const w = await ask(c.api, b.id);
    await c.api.post(`/v1/consultations/${w.id}/withdraw`, {});
    const bActs = [
      b.api.post(`/v1/consultations/${w.id}/accept`, {}),
      b.api.post(`/v1/consultations/${w.id}/propose`, slot),
      b.api.post(`/v1/consultations/${w.id}/decline`, {}),
    ];
    for (const res of await Promise.all(bActs)) await conflict(res, 'withdrawn');
    await conflict(await c.api.post(`/v1/consultations/${w.id}/confirm`, {}), 'withdrawn');
    await conflict(await c.api.post(`/v1/consultations/${w.id}/withdraw`, {}), 'withdrawn');
  });

  it('an action on a request past its expiry expires it first → 409 expired', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    await age(r.id, 73);
    const res = await a.api.post(`/v1/consultations/${r.id}/accept`, {});
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ status: 'expired', allowed: [] });
    expect((await leadOf(r.id)).stage).toBe('closed');
  });

  it('lists: open by default, filters, newest first, cursor', async () => {
    const c = await client();
    const ids: string[] = [];
    const advs = [];
    for (let i = 0; i < 3; i++) {
      const a = await advocate(`Adv ${i}`);
      advs.push(a);
      ids.push((await ask(c.api, a.id)).id);
    }
    await advs[0]!.api.post(`/v1/consultations/${ids[0]}/decline`, {});
    await advs[1]!.api.post(`/v1/consultations/${ids[1]}/accept`, {});
    const open = await c.api.get('/v1/consultations');
    expect(open.body.items.map((i: { id: string }) => i.id)).toEqual([ids[2]]);
    const accepted = await c.api.get('/v1/consultations?status=accepted');
    expect(accepted.body.items.map((i: { id: string }) => i.id)).toEqual([ids[1]]);
    const ended = await c.api.get('/v1/consultations?status=ended');
    expect(ended.body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
    const p1 = await c.api.get('/v1/consultations?status=all&limit=2');
    expect(p1.body.items.map((i: { id: string }) => i.id)).toEqual([ids[2], ids[1]]);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await c.api.get(`/v1/consultations?status=all&limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
    expect(p2.body.nextCursor).toBeNull();
    // the advocate sees their incoming one with leadId; the client never does
    const inc = await advs[2]!.api.get('/v1/consultations');
    expect(inc.body.items).toHaveLength(1);
    expect(inc.body.items[0].leadId).toBeTruthy();
    expect(open.body.items[0].leadId).toBeNull();
    expect((await c.api.get('/v1/consultations?status=bogus')).status).toBe(400);
  });

  it('a lead the advocate already moved on is left alone (stage), deleted lead skipped', async () => {
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    const lead = await leadOf(r.id);
    await a.api.post(`/v1/leads/${lead.id}/quote`, { amountPaise: 500000 });
    await a.api.post(`/v1/consultations/${r.id}/accept`, slot);
    const after = await leadOf(r.id);
    expect(after.stage).toBe('quoted');
    expect((await activities(lead.id)).at(-1)).toMatchObject({ kind: 'note' });

    const r2 = await ask(c.api, (await advocate('B')).id);
    const lead2 = await leadOf(r2.id);
    await db
      .updateTable('leads')
      .set({ deleted_at: new Date() })
      .where('id', '=', lead2.id)
      .execute();
    expect((await c.api.post(`/v1/consultations/${r2.id}/withdraw`, {})).status).toBe(200);
    expect((await leadOf(r2.id)).stage).toBe('new');
  });
});

// --- expiry job -------------------------------------------------------------------------------
describe('expiry job', () => {
  afterEach(async () => {
    await db.deleteFrom('job_runs').execute();
  });

  it('expires pending (72 h) and proposed (time passed) requests, closes the lead, tells the client', async () => {
    const a = await advocate();
    const c = await client();
    const r1 = await ask(c.api, a.id);
    const b = await advocate('Second');
    const r2 = await ask(c.api, b.id);
    await b.api.post(`/v1/consultations/${r2.id}/propose`, slot);
    const fresh = await ask(c.api, (await advocate('Third')).id);

    await age(r1.id, 72);
    await db
      .updateTable('consultation_requests')
      .set({ expires_at: sql<Date>`now() - interval '1 second'` })
      .where('id', '=', r2.id)
      .execute();

    expect(await consultationsTick()).toEqual({ ran: true, value: { expired: 2 } });

    for (const id of [r1.id, r2.id]) {
      const row = await c.api.get(`/v1/consultations/${id}`);
      expect(row.body).toMatchObject({ status: 'expired', endedBy: 'system', expiresAt: null });
      const lead = await leadOf(id);
      expect(lead).toMatchObject({ stage: 'closed', closed_reason: 'lost' });
      expect((await activities(lead.id)).at(-1)).toMatchObject({
        kind: 'closed',
        text: 'Request expired',
        data: { by: 'consultation_expired' },
      });
    }
    expect((await c.api.get(`/v1/consultations/${fresh.id}`)).body.status).toBe('pending');
    const rows = (await bell(c.id)).filter((n) => n.type === 'consultation.expired');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      title: 'Consultation request expired',
      deep_link: expect.stringMatching(/^advo360:\/\/consultations\//),
    });

    // a second run does nothing
    expect(await consultationsTick()).toEqual({ ran: true, value: { expired: 0 } });
    const run = await db
      .selectFrom('job_runs')
      .selectAll()
      .where('name', '=', 'consultations.expire')
      .executeTakeFirstOrThrow();
    expect(run.last_status).toBe('ok');
  });

  it('purge.consultations: reports ended requests older than 24 months, deletes in delete mode', async () => {
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.consultations')!;
    expect(job.destructive).toBe(true);
    const a = await advocate();
    const c = await client();
    const r = await ask(c.api, a.id);
    await a.api.post(`/v1/consultations/${r.id}/decline`, {});
    const r2 = await ask(c.api, (await advocate('B')).id);
    expect(await job.run('report')).toEqual({ wouldDelete: 0 });
    await db
      .updateTable('consultation_requests')
      .set({ ended_at: sql<Date>`now() - interval '25 months'` })
      .where('id', '=', r.id)
      .execute();
    expect(await job.run('report')).toEqual({ wouldDelete: 1 });
    expect(await db.selectFrom('consultation_requests').selectAll().execute()).toHaveLength(2);
    expect(await job.run('delete')).toEqual({ deleted: 1 });
    const left = await db.selectFrom('consultation_requests').select('id').execute();
    expect(left.map((x) => x.id)).toEqual([r2.id]);
    // the lead stays (its own rules), unlinked
    expect(
      await db
        .selectFrom('leads')
        .select('consultation_request_id')
        .where('source', '=', 'client_app')
        .execute(),
    ).toHaveLength(2);
  });
});

import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import {
  call,
  northKm,
  person,
  PUNE,
  responder,
  setLive,
  type Person,
} from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { purgeAccounts } from '../../jobs/purge-accounts.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import type { PushMessage } from '../../lib/providers/types.js';
import { setVideoProviderForTests } from '../../lib/providers/video.js';
import { canJoin } from '../../realtime/rooms.js';
import { activateIfDue, processLive, runSosStaleCheck, runSosTick } from './sos.alerting.js';
import { onSosEmit } from './sos.realtime.js';

const app = createApp();
const pushes: PushMessage[] = [];
const emits: { rooms: string[]; event: string; data: Record<string, unknown> }[] = [];

beforeAll(() => {
  setPushProviderForTests({
    name: 'log',
    send: async (m) => {
      pushes.push(m);
      return { ok: true, messageId: `m-${pushes.length}` };
    },
  });
  onSosEmit((rooms, event, data) =>
    emits.push({ rooms, event, data: data as Record<string, unknown> }),
  );
});
afterAll(() => setPushProviderForTests(null));
beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
  pushes.length = 0;
  emits.length = 0;
  setVideoProviderForTests(null);
});

const LOC = { lat: PUNE.lat, lng: PUNE.lng, accuracyM: 15 };
const paths = (res: request.Response) =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);
const emitted = (event: string, room?: string) =>
  emits.filter((e) => e.event === event && (!room || e.rooms.includes(room)));

async function raise(c: Person, body: Record<string, unknown> = {}) {
  const res = await call(app, c.token).post('/v1/sos', { category: 'A', location: LOC, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.incident.id as string;
}
async function raiseActive(c: Person, body: Record<string, unknown> = {}) {
  const id = await raise(c, body);
  const res = await call(app, c.token).post(`/v1/sos/${id}/send-now`);
  expect(res.status).toBe(200);
  return id;
}
const responderRow = (incidentId: string, advocateId: string) =>
  db
    .selectFrom('sos_responders')
    .selectAll()
    .where('incident_id', '=', incidentId)
    .where('advocate_id', '=', advocateId)
    .executeTakeFirst();
const incidentRow = (id: string) =>
  db.selectFrom('sos_incidents').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
async function backdate(
  id: string,
  column: 'band_started_at' | 'activated_at' | 'last_activity_at' | 'last_wave_at',
  seconds: number,
) {
  await db
    .updateTable('sos_incidents')
    .set({ [column]: sql<Date>`now() - make_interval(secs => ${seconds})` })
    .where('id', '=', id)
    .execute();
}

// ---------------------------------------------------------------------------------------------
describe('raise (requester)', () => {
  it('create → countdown with preview; send-now → active with a chat thread', async () => {
    const c = await person(app, 'client');
    await responder(app, northKm(1));
    await responder(app, northKm(6)); // within the widest ring (7 km in tests)
    const res = await call(app, c.token).post('/v1/sos', {
      category: 'A',
      location: LOC,
      addressText: 'Near FC Road',
      note: 'Being followed',
    });
    expect(res.status).toBe(201);
    expect(res.body.preview).toEqual({ advocatesInRange: 2, contacts: 0 });
    expect(res.body.incident).toMatchObject({
      status: 'countdown',
      category: 'A',
      band: null,
      myRole: 'requester',
      note: 'Being followed',
      addressText: 'Near FC Road',
      videoAvailable: false,
    });
    expect(res.body.incident).not.toHaveProperty('emergencyNumbers');
    expect(res.body.incident.code).toMatch(/^SOS-\d{4}-\d{6}$/);
    const raw = await incidentRow(res.body.incident.id);
    expect(raw.note_enc).not.toContain('Being followed'); // encrypted at rest

    const now = await call(app, c.token).post(`/v1/sos/${res.body.incident.id}/send-now`);
    // first ring only (widening is by time now, never at once)
    expect(now.body.incident).toMatchObject({ status: 'active', band: 2, currentRingKm: 2 });
    expect(now.body.incident.nextRingAt).toEqual(expect.any(String));
    expect(now.body.incident.chatThreadId).toEqual(expect.any(String));
    // second activation is harmless
    expect(await activateIfDue(res.body.incident.id, true)).toBe(false);
  });

  it('fast path: activates by itself when the countdown ends (~3 s)', async () => {
    const c = await person(app, 'client');
    const id = await raise(c, { countdownSec: 3 });
    await new Promise((r) => setTimeout(r, 3600));
    expect((await incidentRow(id)).status).toBe('active');
  });

  it('the tick is the safety net for a due countdown', async () => {
    const c = await person(app, 'client');
    const id = await raise(c);
    await db
      .updateTable('sos_incidents')
      .set({
        countdown_ends_at: sql<Date>`now() - interval '1 second'`,
        next_check_at: sql<Date>`now() - interval '1 second'`,
      })
      .where('id', '=', id)
      .execute();
    expect((await runSosTick()).incidents).toBe(1);
    expect((await incidentRow(id)).status).toBe('active');
  });

  it('Idempotency-Key replays the first response', async () => {
    const c = await person(app, 'client');
    const send = () =>
      request(app)
        .post('/v1/sos')
        .set(bearer(c.token))
        .set('Idempotency-Key', 'sos-key-1')
        .send({ category: 'B', location: LOC });
    const a = await send();
    const b = await send();
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body.incident.id).toBe(a.body.incident.id);
  });

  it('401; advocate may raise by default (11a); 400 bad body', async () => {
    expect((await request(app).post('/v1/sos').send({ location: LOC })).status).toBe(401);
    const a = await responder(app, null);
    const r = await call(app, a.token).post('/v1/sos', { location: LOC });
    expect(r.status).toBe(201);
    expect(r.body.incident.requesterType).toBe('advocate');
    const c = await person(app, 'client');
    const bad = await call(app, c.token).post('/v1/sos', {
      category: 'C',
      location: { lat: 0, lng: 0 },
      countdownSec: 1,
    });
    expect(bad.status).toBe(400);
    expect(paths(bad)).toEqual(
      expect.arrayContaining(['category', 'location.lat', 'countdownSec']),
    );
  });

  it('X-Refresh-Token: expired/missing access token + valid refresh → 201 (logged); bad refresh → 401', async () => {
    const c = await person(app, 'client');
    const res = await request(app)
      .post('/v1/sos')
      .set('Authorization', 'Bearer expired.or.bad')
      .set('X-Refresh-Token', c.refresh)
      .send({ category: 'A', location: LOC });
    expect(res.status).toBe(201);
    const events = await db
      .selectFrom('sos_events')
      .select('type')
      .where('incident_id', '=', res.body.incident.id)
      .execute();
    expect(events.map((e) => e.type)).toContain('auth_via_refresh');
    const bad = await request(app)
      .post('/v1/sos')
      .set('X-Refresh-Token', 'not-a-token')
      .send({ category: 'A', location: LOC });
    expect(bad.status).toBe(401);
    // the fallback is for POST /v1/sos only
    const other = await request(app).get('/v1/sos/active').set('X-Refresh-Token', c.refresh);
    expect(other.status).toBe(401);
  });

  it('one open SOS: second → 409 SOS_ALREADY_ACTIVE with the incident', async () => {
    const c = await person(app, 'client');
    const id = await raise(c);
    const res = await call(app, c.token).post('/v1/sos', { location: LOC });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SOS_ALREADY_ACTIVE');
    expect(res.body.error.details.incident).toEqual({ id, status: 'countdown' });
  });

  it('3 per 24 h → 4th is 429 SOS_LIMIT_REACHED; countdown cancels do not count; admin lift', async () => {
    const c = await person(app, 'client');
    // a cancelled one first: does not count
    const cancelled = await raise(c);
    expect((await call(app, c.token).post(`/v1/sos/${cancelled}/cancel`)).status).toBe(204);
    for (let n = 0; n < 3; n += 1) {
      const id = await raiseActive(c);
      await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    }
    const res = await call(app, c.token).post('/v1/sos', { location: LOC });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('SOS_LIMIT_REACHED');
    expect(JSON.stringify([res.body.error.message, res.body.error.details ?? null])).not.toMatch(
      /112|emergency/i,
    );

    const mod = await signedInAdmin(app, ['moderator']);
    const lift = await request(app)
      .post(`/v1/admin/users/${c.id}/sos-limit-lift`)
      .set(bearer(mod.accessToken));
    expect(lift.status).toBe(200);
    expect(lift.body.limitLiftedUntil).toEqual(expect.any(String));
    expect((await call(app, c.token).post('/v1/sos', { location: LOC })).status).toBe(201);
  });

  it('SOS suspended → 403 SOS_SUSPENDED; cooldown → 429 SOS_COOLDOWN', async () => {
    const c = await person(app, 'client');
    await db
      .insertInto('sos_settings')
      .values({ user_id: c.id, sos_suspended_at: new Date() })
      .onConflict((oc) => oc.column('user_id').doUpdateSet({ sos_suspended_at: new Date() }))
      .execute();
    const r = await call(app, c.token).post('/v1/sos', { location: LOC });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('SOS_SUSPENDED');
    await db
      .updateTable('sos_settings')
      .set({ sos_suspended_at: null, cooldown_until: new Date(Date.now() + 3600_000) })
      .where('user_id', '=', c.id)
      .execute();
    const r2 = await call(app, c.token).post('/v1/sos', { location: LOC });
    expect(r2.status).toBe(429);
    expect(r2.body.error.code).toBe('SOS_COOLDOWN');
  });

  it('cancel only during the countdown; resolve only after; other users → 404', async () => {
    const c = await person(app, 'client');
    const other = await person(app, 'client');
    const id = await raise(c);
    expect((await call(app, other.token).post(`/v1/sos/${id}/cancel`)).status).toBe(404);
    expect((await call(app, other.token).get(`/v1/sos/${id}`)).status).toBe(404);
    const early = await call(app, c.token).post(`/v1/sos/${id}/resolve`, {
      resolution: 'marked_safe',
    });
    expect(early.body.error.code).toBe('SOS_STATE_CONFLICT');
    await call(app, c.token).post(`/v1/sos/${id}/send-now`);
    const late = await call(app, c.token).post(`/v1/sos/${id}/cancel`);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('SOS_STATE_CONFLICT');
    const done = await call(app, c.token).post(`/v1/sos/${id}/resolve`, {
      resolution: 'marked_safe',
    });
    expect(done.body.incident).toMatchObject({ status: 'resolved', resolution: 'marked_safe' });
    expect(emitted('sos:ended', `sos:${id}`)).toHaveLength(1);
    expect((await call(app, c.token).get('/v1/sos/active')).status).toBe(204);
  });

  it('GET /v1/sos/active restores the open SOS', async () => {
    const c = await person(app, 'client');
    const id = await raise(c);
    const res = await call(app, c.token).get('/v1/sos/active');
    expect(res.body.incident.id).toBe(id);
  });

  it('location batch updates lastLocation and goes to the room', async () => {
    const c = await person(app, 'client');
    const id = await raiseActive(c);
    const res = await call(app, c.token).post(`/v1/sos/${id}/location`, {
      points: [
        { lat: 18.521, lng: 73.861, accuracyM: 10 },
        { lat: 18.522, lng: 73.862, accuracyM: 8 },
      ],
    });
    expect(res.status).toBe(204);
    const view = await call(app, c.token).get(`/v1/sos/${id}`);
    expect(view.body.incident.lastLocation).toMatchObject({ lat: 18.522, lng: 73.862 });
    const ev = emitted('sos:location', `sos:${id}`);
    expect(ev.at(-1)!.data).toMatchObject({ from: 'requester', lat: 18.522 });
    const pts = await db
      .selectFrom('sos_location_points')
      .select('id')
      .where('incident_id', '=', id)
      .execute();
    expect(pts).toHaveLength(2);
    expect((await call(app, c.token).post(`/v1/sos/${id}/location`, { points: [] })).status).toBe(
      400,
    );
  });

  it('settings round-trip; no emergency numbers; history', async () => {
    const c = await person(app, 'client');
    const s = await call(app, c.token).put('/v1/sos/settings', {
      countdownSec: 10,
      defaultCategory: 'B',
    });
    expect(s.body).toMatchObject({ countdownSec: 10, defaultCategory: 'B', suspended: false });
    expect((await call(app, c.token).put('/v1/sos/settings', { countdownSec: 2 })).status).toBe(
      400,
    );
    const created = await call(app, c.token).post('/v1/sos', { location: LOC });
    expect(created.body.incident.category).toBe('B');
    const n = await call(app, c.token).get('/v1/sos/emergency-numbers');
    expect(n.status).toBeGreaterThanOrEqual(400);
    const h = await call(app, c.token).get('/v1/sos/history');
    expect(h.body.items).toHaveLength(1);
    expect(h.body.stats).toMatchObject({ raised: 1, responded: 0 });
  });
});

// ---------------------------------------------------------------------------------------------
describe('alerting', () => {
  it('wave 1 only to eligible advocates in the first ring; no widening at once', async () => {
    const c = await person(app, 'client');
    const ok1 = await responder(app, northKm(1));
    const ok4 = await responder(app, northKm(4));
    const unavailable = await responder(app, northKm(1), { available: false });
    const unverified = await responder(app, northKm(1), { status: 'pending' });
    const stale = await responder(app, northKm(1));
    await setLive(stale.id, northKm(1), 31);
    const sharingOff = await responder(app, northKm(1));
    await db
      .updateTable('advocate_profiles')
      .set({ location_sharing: false })
      .where('user_id', '=', sharingOff.id)
      .execute();
    const smallRadius = await responder(app, northKm(4), { radiusKm: 2 });
    const blocked = await responder(app, northKm(1));
    await db.insertInto('blocks').values({ blocker_id: blocked.id, blocked_id: c.id }).execute();
    const suspendedUser = await responder(app, northKm(1));
    await db
      .updateTable('users')
      .set({ status: 'suspended' })
      .where('id', '=', suspendedUser.id)
      .execute();
    const chamberOnly = await responder(app, null);
    await db
      .updateTable('advocate_profiles')
      .set({
        chamber_location: sql<string>`ST_SetSRID(ST_MakePoint(73.86, 18.521), 4326)::geography`,
      })
      .where('user_id', '=', chamberOnly.id)
      .execute();

    const id = await raiseActive(c);
    const notified = await db
      .selectFrom('sos_responders')
      .select(['advocate_id', 'band_km'])
      .where('incident_id', '=', id)
      .execute();
    expect(new Map(notified.map((r) => [r.advocate_id, r.band_km]))).toEqual(
      new Map([[ok1.id, 2]]),
    );
    expect((await incidentRow(id)).current_band_km).toBe(2);
    await backdate(id, 'band_started_at', 16);
    await processLive(id);
    expect((await responderRow(id, ok4.id))?.band_km).toBe(5);
    for (const x of [
      unavailable,
      unverified,
      stale,
      sharingOff,
      smallRadius,
      blocked,
      suspendedUser,
      chamberOnly,
    ]) {
      expect(emitted('sos:incoming', `user:${x.id}`)).toHaveLength(0);
    }
    const inc = emitted('sos:incoming', `user:${ok1.id}`)[0]!.data;
    expect(inc).toMatchObject({ incidentId: id, category: 'A', distanceKm: 1, band: 2 });
    expect(JSON.stringify(inc)).not.toMatch(/lat|lng|Client Person/);
    // push: critical = immediate delivery, normal notification sound
    const p = pushes.find((m) => m.data.type === 'sos.incoming' && m.data.incidentId === id);
    expect(p?.priority).toBe('critical');
    expect(p?.body).toContain('Category A');
  });

  it('timed widening: next ring after SOS_RING_STEP_SECONDS (15 s)', async () => {
    const c = await person(app, 'client');
    const near = await Promise.all([1, 1.2, 1.4].map((km) => responder(app, northKm(km))));
    const far = await responder(app, northKm(4));
    const id = await raiseActive(c);
    expect((await incidentRow(id)).current_band_km).toBe(2);
    expect(await responderRow(id, far.id)).toBeUndefined();
    await backdate(id, 'band_started_at', 10);
    await processLive(id);
    expect((await incidentRow(id)).current_band_km).toBe(2); // not yet
    await backdate(id, 'band_started_at', 16);
    await processLive(id);
    expect((await incidentRow(id)).current_band_km).toBe(5);
    expect((await responderRow(id, far.id))?.band_km).toBe(5);
    expect(near).toHaveLength(3);
  });

  it('category B uses the same step; widening stops at 2 accepted', async () => {
    const c = await person(app, 'client');
    const near = await Promise.all([1, 1.2, 1.4].map((km) => responder(app, northKm(km))));
    const id = await raiseActive(c, { category: 'B' });
    await backdate(id, 'band_started_at', 10);
    await processLive(id);
    expect((await incidentRow(id)).current_band_km).toBe(2);
    for (const a of near.slice(0, 2)) await call(app, a.token).post(`/v1/sos/${id}/accept`);
    await backdate(id, 'band_started_at', 200);
    await processLive(id);
    expect((await incidentRow(id)).current_band_km).toBe(2);
  });

  it('at the widest ring: re-check every 60 s finds advocates who became eligible', async () => {
    const c = await person(app, 'client');
    const id = await raiseActive(c);
    for (const ring of [5, 7]) {
      await backdate(id, 'band_started_at', 16);
      await processLive(id);
      expect((await incidentRow(id)).current_band_km).toBe(ring);
    }
    const late = await responder(app, northKm(6));
    await processLive(id);
    expect(await responderRow(id, late.id)).toBeUndefined();
    await backdate(id, 'last_wave_at', 61);
    await processLive(id);
    expect((await responderRow(id, late.id))?.band_km).toBe(7);
  });

  it('repeat push every 30 s, 3 in total, stops when seen', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const b = await responder(app, northKm(1.5));
    const id = await raiseActive(c);
    const count = (who: string) =>
      db
        .selectFrom('notification_deliveries')
        .select(sql<string>`count(*)`.as('n'))
        .where('user_id', '=', who)
        .executeTakeFirstOrThrow()
        .then((r) => Number(r.n));
    expect(await count(a.id)).toBe(1);
    await call(app, b.token).post(`/v1/sos/${id}/seen`);
    for (let n = 0; n < 4; n += 1) {
      await db
        .updateTable('sos_responders')
        .set({ last_push_at: sql<Date>`now() - interval '31 seconds'` })
        .where('incident_id', '=', id)
        .execute();
      await processLive(id);
    }
    expect(await count(a.id)).toBe(3);
    expect(await count(b.id)).toBe(1);
    // one bell row only
    const rows = await db
      .selectFrom('notifications')
      .select('id')
      .where('user_id', '=', a.id)
      .where('type', '=', 'sos.incoming')
      .execute();
    expect(rows).toHaveLength(1);
  });

  it('category A unanswered 10 min → sos.unanswered to moderators once', async () => {
    const mod = await signedInAdmin(app, ['moderator']);
    const c = await person(app, 'client');
    const id = await raiseActive(c);
    await backdate(id, 'activated_at', 601);
    await processLive(id);
    await processLive(id);
    const rows = await db
      .selectFrom('admin_notifications')
      .select(['type', 'admin_id'])
      .where('type', '=', 'sos.unanswered')
      .execute();
    expect(rows).toEqual([{ type: 'sos.unanswered', admin_id: mod.id }]);
  });

  it('staleCheck: 6 h idle → resolved / timed_out', async () => {
    const c = await person(app, 'client');
    const id = await raiseActive(c);
    await backdate(id, 'last_activity_at', 6 * 3600 + 5);
    expect(await runSosStaleCheck()).toEqual({ closed: 1 });
    expect(await incidentRow(id)).toMatchObject({ status: 'resolved', resolution: 'timed_out' });
  });
});

// ---------------------------------------------------------------------------------------------
describe('responder', () => {
  async function scene() {
    const c = await person(app, 'client', 'Priya Client');
    const a = await responder(app, northKm(1), { name: 'Adv Near' });
    const b = await responder(app, northKm(1.5), { name: 'Adv Two' });
    const id = await raiseActive(c, { note: 'Help near gate 2' });
    return { c, a, b, id };
  }

  it('brief before accept: no name, note or coordinates; full view 404', async () => {
    const { a, id } = await scene();
    const brief = await call(app, a.token).get(`/v1/sos/${id}/brief`);
    expect(brief.status).toBe(200);
    expect(brief.body).toEqual({
      incidentId: id,
      category: 'A',
      requesterType: 'client',
      distanceKm: 1,
      raisedAt: expect.any(String),
      status: 'active',
      acceptedCount: 0,
      myStatus: 'notified',
      hasMessage: false,
      messageType: null,
      imageCount: 0,
      hasVideo: false,
    });
    expect((await call(app, a.token).get(`/v1/sos/${id}`)).status).toBe(404);
    expect((await call(app, a.token).get(`/v1/sos/${id}/report`)).status).toBe(404);
    const inc = await call(app, a.token).get('/v1/sos/incoming');
    expect(inc.body.items.map((i: { incidentId: string }) => i.incidentId)).toEqual([id]);
    expect(await canJoin('sos', a.id, id)).toBe(false);
  });

  it('accept → exact location, note, chat thread + system message, room access; requester gets sos:responder', async () => {
    const { c, a, b, id } = await scene();
    const res = await call(app, a.token).post(`/v1/sos/${id}/accept`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      requester: { id: c.id, name: 'Priya Client' },
      exactLocation: { lat: LOC.lat, lng: LOC.lng },
      note: 'Help near gate 2',
      participants: [c.id, a.id],
      responder: { id: a.id, status: 'accepted' },
    });
    const thread = res.body.chatThreadId as string;
    const members = await db
      .selectFrom('chat_members')
      .select('user_id')
      .where('thread_id', '=', thread)
      .execute();
    expect(members.map((m) => m.user_id).sort()).toEqual([c.id, a.id].sort());
    const msgs = await db
      .selectFrom('messages')
      .select(['kind', 'body'])
      .where('thread_id', '=', thread)
      .execute();
    expect(msgs.every((m) => m.kind === 'system')).toBe(true);
    expect(await canJoin('sos', a.id, id)).toBe(true);
    expect(await canJoin('sos', b.id, id)).toBe(false);
    expect(emitted('sos:responder', `user:${c.id}`)[0]!.data).toMatchObject({
      responder: { id: a.id, status: 'accepted' },
    });
    expect((await incidentRow(id)).status).toBe('responding');
    // the not-accepted one still can't see the exact location
    expect((await call(app, b.token).get(`/v1/sos/${id}`)).status).toBe(404);
    const full = await call(app, a.token).get(`/v1/sos/${id}`);
    expect(full.body.incident).toMatchObject({
      myRole: 'responder',
      lastLocation: { lat: LOC.lat },
    });
    // requester push sos.update (sent without await by the accept route: wait for it)
    await vi.waitFor(() =>
      expect(pushes.some((p) => p.data.type === 'sos.update' && p.data.incidentId === id)).toBe(
        true,
      ),
    );
  });

  it('max 5 accepted: 6th → 409 SOS_ALREADY_ACCEPTED; accept after end → 409', async () => {
    const c = await person(app, 'client');
    const six = await Promise.all(
      [1, 1.1, 1.2, 1.3, 1.4, 1.5].map((km) => responder(app, northKm(km))),
    );
    const id = await raiseActive(c);
    for (const a of six.slice(0, 5))
      expect((await call(app, a.token).post(`/v1/sos/${id}/accept`)).status).toBe(200);
    const sixth = await call(app, six[5]!.token).post(`/v1/sos/${id}/accept`);
    expect(sixth.status).toBe(409);
    expect(sixth.body.error.code).toBe('SOS_ALREADY_ACCEPTED');
    expect(emitted('sos:closed', `user:${six[5]!.id}`)[0]!.data).toMatchObject({
      reason: 'enough_responders',
    });
    await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    const after = await call(app, six[5]!.token).post(`/v1/sos/${id}/accept`);
    expect(after.body.error.code).toBe('SOS_STATE_CONFLICT');
  });

  it('on_the_way → reached; reach confirmed within 150 m only', async () => {
    const { c, a, b, id } = await scene();
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    await call(app, b.token).post(`/v1/sos/${id}/accept`);
    const otw = await call(app, a.token).post(`/v1/sos/${id}/status`, {
      status: 'on_the_way',
      location: northKm(0.6),
      etaSec: 300,
    });
    expect(otw.body.responder).toMatchObject({
      status: 'on_the_way',
      etaSec: 300,
      distanceKm: 0.6,
    });
    // responder location goes to the requester only
    const loc = emitted('sos:location').at(-1)!;
    expect(loc.rooms).toEqual([`user:${c.id}`]);
    const near = await call(app, a.token).post(`/v1/sos/${id}/status`, {
      status: 'reached',
      location: northKm(0.1),
    });
    expect(near.body.responder).toMatchObject({ status: 'reached', reachConfirmed: true });
    const far = await call(app, b.token).post(`/v1/sos/${id}/status`, {
      status: 'reached',
      location: northKm(0.5),
    });
    expect(far.body.responder.reachConfirmed).toBe(false);
    expect((await incidentRow(id)).first_reach_at).not.toBeNull();
    const back = await call(app, a.token).post(`/v1/sos/${id}/status`, { status: 'on_the_way' });
    expect(back.status).toBe(409);
  });

  it('withdraw the last responder → active again, widening resumes; decline', async () => {
    const { a, b, id } = await scene();
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    expect(
      (await call(app, a.token).post(`/v1/sos/${id}/withdraw`, { reason: 'Car broke down' }))
        .status,
    ).toBe(204);
    expect((await incidentRow(id)).status).toBe('active');
    expect((await responderRow(id, a.id))?.status).toBe('withdrawn');
    expect(await canJoin('sos', a.id, id)).toBe(false);
    expect((await call(app, b.token).post(`/v1/sos/${id}/decline`)).status).toBe(204);
    expect((await responderRow(id, b.id))?.status).toBe('declined');
    expect((await call(app, a.token).post(`/v1/sos/${id}/accept`)).status).toBe(409);
  });

  it('false alert → report + admin notification, reporter taken off; requester untouched', async () => {
    const mod = await signedInAdmin(app, ['moderator']);
    const { c, a, id } = await scene();
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    expect(
      (await call(app, a.token).post(`/v1/sos/${id}/false-alert`, { note: 'Nobody there' })).status,
    ).toBe(204);
    const report = await db
      .selectFrom('reports')
      .selectAll()
      .where('target_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(report).toMatchObject({
      target_type: 'sos',
      reason: 'false_alert',
      reporter_id: a.id,
      status: 'open',
    });
    const notes = await db
      .selectFrom('admin_notifications')
      .select(['type', 'admin_id'])
      .where('type', '=', 'sos.false_alert')
      .execute();
    expect(notes).toEqual([{ type: 'sos.false_alert', admin_id: mod.id }]);
    expect((await responderRow(id, a.id))?.status).toBe('withdrawn');
    expect((await incidentRow(id)).status).toBe('active');
    const settings = await db
      .selectFrom('sos_settings')
      .selectAll()
      .where('user_id', '=', c.id)
      .executeTakeFirst();
    expect(settings?.cooldown_until ?? null).toBeNull();
  });

  it('not alerted → 404; client → 403; unverified advocate → 403', async () => {
    const { c, id } = await scene();
    const stranger = await responder(app, northKm(30));
    expect((await call(app, stranger.token).get(`/v1/sos/${id}/brief`)).status).toBe(404);
    expect((await call(app, stranger.token).post(`/v1/sos/${id}/accept`)).status).toBe(404);
    const r = await call(app, c.token).post(`/v1/sos/${id}/accept`);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
    const pending = await responder(app, northKm(1), { status: 'pending' });
    expect((await call(app, pending.token).get(`/v1/sos/${id}/brief`)).body.error.code).toBe(
      'ADVOCATE_NOT_VERIFIED',
    );
  });

  it('stats.sosResponded counts accepted / on_the_way / reached', async () => {
    const { c, a, id } = await scene();
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    const me = await call(app, a.token).get('/v1/advocates/me');
    expect(me.body.stats.sosResponded).toBe(1);
    const pub = await call(app, c.token).get(`/v1/advocates/${a.id}`);
    expect(pub.body.stats.sosResponded).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('call control', () => {
  async function accepted() {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const b = await responder(app, northKm(1.5));
    const id = await raiseActive(c);
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    return { c, a, b, id };
  }

  it('requester calls the accepted responder: ringing → answer → end; videoAvailable false; logged', async () => {
    const { c, a, id } = await accepted();
    const start = await call(app, c.token).post(`/v1/sos/${id}/calls`, {});
    expect(start.status).toBe(201);
    expect(start.body).toMatchObject({
      incidentId: id,
      callerId: c.id,
      calleeId: a.id,
      participants: [c.id, a.id],
      status: 'ringing',
      provider: 'none',
      videoAvailable: false,
      providerData: null,
    });
    const callId = start.body.callId as string;
    expect(emitted('sos:call:ringing', `user:${a.id}`)[0]!.data).toMatchObject({
      callId,
      from: { id: c.id },
    });
    // offline (no gateway in tests) → push sos.call
    await vi.waitFor(
      () =>
        expect(pushes.some((p) => p.data.type === 'sos.call' && p.data.callId === callId)).toBe(
          true,
        ),
      { timeout: 5000 },
    );
    // the caller can't answer their own call
    expect((await call(app, c.token).post(`/v1/sos/${id}/calls/${callId}/answer`)).status).toBe(
      404,
    );
    const ans = await call(app, a.token).post(`/v1/sos/${id}/calls/${callId}/answer`);
    expect(ans.body.status).toBe('active');
    expect(emitted('sos:call:answered', `user:${c.id}`)).toHaveLength(1);
    const end = await call(app, a.token).post(`/v1/sos/${id}/calls/${callId}/end`);
    expect(end.body).toMatchObject({ status: 'ended', endReason: 'hung_up' });
    expect(emitted('sos:call:ended', `user:${c.id}`)).toHaveLength(1);
    const again = await call(app, a.token).post(`/v1/sos/${id}/calls/${callId}/end`);
    expect(again.body.error.code).toBe('SOS_CALL_STATE_CONFLICT');
    const report = await call(app, c.token).get(`/v1/sos/${id}/report`);
    expect(report.body.calls).toHaveLength(1);
    expect(report.body.timeline.map((t: { kind: string }) => t.kind)).toEqual(
      expect.arrayContaining(['call_started', 'call_answered', 'call_ended']),
    );
  });

  it('responder calls the requester; decline; busy pair → 409', async () => {
    const { c, a, id } = await accepted();
    const start = await call(app, a.token).post(`/v1/sos/${id}/calls`, { calleeId: randomUUID() });
    expect(start.body.calleeId).toBe(c.id); // a responder always calls the requester
    const busy = await call(app, c.token).post(`/v1/sos/${id}/calls`, {});
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('SOS_CALL_IN_PROGRESS');
    const dec = await call(app, c.token).post(`/v1/sos/${id}/calls/${start.body.callId}/decline`);
    expect(dec.body.status).toBe('declined');
    expect(emitted('sos:call:declined', `user:${a.id}`)).toHaveLength(1);
  });

  it('non-participants: not-accepted responder, stranger, contact-less user → 404; calleeId must be accepted', async () => {
    const { c, b, id } = await accepted();
    const stranger = await person(app, 'client');
    expect((await call(app, b.token).post(`/v1/sos/${id}/calls`, {})).status).toBe(404);
    expect((await call(app, stranger.token).post(`/v1/sos/${id}/calls`, {})).status).toBe(404);
    const bad = await call(app, c.token).post(`/v1/sos/${id}/calls`, { calleeId: b.id });
    expect(bad.status).toBe(400);
    expect(paths(bad)).toContain('calleeId');
    const start = await call(app, c.token).post(`/v1/sos/${id}/calls`, {});
    expect(
      (await call(app, b.token).post(`/v1/sos/${id}/calls/${start.body.callId}/answer`)).status,
    ).toBe(404);
    expect(
      (await call(app, stranger.token).post(`/v1/sos/${id}/calls/${start.body.callId}/end`)).status,
    ).toBe(404);
  });

  it('unanswered call → missed after the ring time (runner)', async () => {
    const { c, a, id } = await accepted();
    const start = await call(app, c.token).post(`/v1/sos/${id}/calls`, {});
    await db
      .updateTable('sos_calls')
      .set({ ring_expires_at: sql<Date>`now() - interval '1 second'` })
      .execute();
    expect((await runSosTick()).missedCalls).toBe(1);
    const row = await db
      .selectFrom('sos_calls')
      .selectAll()
      .where('id', '=', start.body.callId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'missed', end_reason: 'missed' });
    expect(emitted('sos:call:ended', `user:${a.id}`).at(-1)!.data).toMatchObject({
      reason: 'missed',
    });
  });

  it('calls end when the incident ends or the responder withdraws', async () => {
    const { c, a, b, id } = await accepted();
    await call(app, b.token).post(`/v1/sos/${id}/accept`);
    const toA = await call(app, c.token).post(`/v1/sos/${id}/calls`, { calleeId: a.id });
    await call(app, a.token).post(`/v1/sos/${id}/calls/${toA.body.callId}/answer`);
    const toB = await call(app, c.token).post(`/v1/sos/${id}/calls`, { calleeId: b.id });
    await call(app, a.token).post(`/v1/sos/${id}/withdraw`);
    const rowA = await db
      .selectFrom('sos_calls')
      .selectAll()
      .where('id', '=', toA.body.callId)
      .executeTakeFirstOrThrow();
    expect(rowA).toMatchObject({ status: 'ended', end_reason: 'withdrawn' });
    await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    const rowB = await db
      .selectFrom('sos_calls')
      .selectAll()
      .where('id', '=', toB.body.callId)
      .executeTakeFirstOrThrow();
    expect(rowB).toMatchObject({ status: 'missed', end_reason: 'incident_ended' });
    expect(
      (await call(app, c.token).post(`/v1/sos/${id}/calls`, { calleeId: b.id })).body.error.code,
    ).toBe('SOS_STATE_CONFLICT');
  });

  it('a video provider plugs in (no token at start; callee token on answer; 11v)', async () => {
    setVideoProviderForTests({
      name: 'fake',
      available: async () => true,
      ensureRoom: async () => undefined,
      joinData: async ({ room, userId }) => ({ url: 'wss://x', room, token: `t-${userId}` }),
      closeRoom: async () => undefined,
      verifyWebhook: async () => {
        throw new Error('no');
      },
    });
    const { c, a, id } = await accepted();
    const start = await call(app, c.token).post(`/v1/sos/${id}/calls`, {});
    expect(start.body).toMatchObject({
      provider: 'fake',
      videoAvailable: true,
      providerData: null,
    });
    const ans = await call(app, a.token).post(`/v1/sos/${id}/calls/${start.body.callId}/answer`);
    expect(ans.body.providerData).toEqual({
      url: 'wss://x',
      room: `sos_${id}_${start.body.callId}`,
      token: `t-${a.id}`,
    });
    expect((await call(app, c.token).get(`/v1/sos/${id}`)).body.incident.videoAvailable).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('trusted contacts (option A)', () => {
  it('CRUD, max 10, order, encrypted phone, duplicates, idempotency', async () => {
    const c = await person(app, 'client');
    const add = (n: number, key?: string) =>
      request(app)
        .post('/v1/sos/contacts')
        .set(bearer(c.token))
        .set(key ? { 'Idempotency-Key': key } : {})
        .send({
          name: `Contact ${n}`,
          phone: `98220${String(n).padStart(5, '0')}`,
          relation: 'Friend',
        });
    const first = await add(1, 'k1');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      name: 'Contact 1',
      phone: '+919822000001',
      appUser: false,
      link: { status: 'none', account: null },
      sms: 'later',
    });
    expect((await add(1, 'k1')).body.id).toBe(first.body.id);
    const dup = await add(1);
    expect(dup.body.error.code).toBe('CONTACT_EXISTS');
    const raw = await db
      .selectFrom('trusted_contacts')
      .select('phone_e164')
      .executeTakeFirstOrThrow();
    expect(raw.phone_e164).not.toContain('9822000001');
    for (let n = 2; n <= 10; n += 1) expect((await add(n)).status).toBe(201);
    expect((await add(11)).body.error.code).toBe('CONTACTS_LIMIT');
    const list = await call(app, c.token).get('/v1/sos/contacts');
    const ids = list.body.items.map((i: { id: string }) => i.id);
    const reordered = await call(app, c.token).put('/v1/sos/contacts/order', {
      ids: [...ids].reverse(),
    });
    expect(reordered.body.items[0].id).toBe(ids.at(-1));
    expect(
      (await call(app, c.token).put('/v1/sos/contacts/order', { ids: ids.slice(1) })).status,
    ).toBe(400);
    const p = await call(app, c.token).patch(`/v1/sos/contacts/${ids[0]}`, { name: 'Mom' });
    expect(p.body.name).toBe('Mom');
    expect((await call(app, c.token).del(`/v1/sos/contacts/${ids[0]}`)).status).toBe(204);
    const other = await person(app, 'client');
    expect((await call(app, other.token).del(`/v1/sos/contacts/${ids[1]}`)).status).toBe(404);
    expect(
      (await call(app, c.token).post('/v1/sos/contacts', { name: 'Me', phone: c.phone.slice(3) }))
        .status,
    ).toBe(400);
  });

  it('invite → accept → confirm; only confirmed contacts get the alert push + room access', async () => {
    const c = await person(app, 'client', 'Requester R');
    const friend = await person(app, 'client', 'Friend F');
    const contact = await call(app, c.token).post('/v1/sos/contacts', {
      name: 'F',
      phone: friend.phone.slice(3),
    });
    const cid = contact.body.id as string;
    const noApp = await call(app, c.token).post('/v1/sos/contacts', {
      name: 'X',
      phone: '9000000001',
    });
    expect(
      (await call(app, c.token).post(`/v1/sos/contacts/${noApp.body.id}/invite`)).body.error.code,
    ).toBe('CONTACT_NOT_ON_APP');

    // confirm before accept → 409
    const inv = await call(app, c.token).post(`/v1/sos/contacts/${cid}/invite`);
    expect(inv.body.link).toEqual({ status: 'invited', account: null }); // no name leak yet
    expect(
      (await call(app, c.token).post(`/v1/sos/contacts/${cid}/confirm-link`, { confirm: true }))
        .status,
    ).toBe(409);

    // invited but not confirmed: an SOS does not reach them
    const before = await raiseActive(c);
    expect(await canJoin('sos', friend.id, before)).toBe(false);
    expect(pushes.some((p) => p.data.type === 'sos.contact_alert')).toBe(false);
    await call(app, c.token).post(`/v1/sos/${before}/resolve`, { resolution: 'marked_safe' });

    const invites = await call(app, friend.token).get('/v1/sos/contact-invites');
    expect(invites.body.items).toEqual([
      {
        id: cid,
        status: 'invited',
        from: { id: c.id, name: 'Requester R', photoUrl: null },
        invitedAt: expect.any(String),
      },
    ]);
    const stranger = await person(app, 'client');
    expect(
      (await call(app, stranger.token).post(`/v1/sos/contact-invites/${cid}/accept`)).status,
    ).toBe(404);
    await call(app, friend.token).post(`/v1/sos/contact-invites/${cid}/accept`);
    const shown = await call(app, c.token).get('/v1/sos/contacts');
    expect(shown.body.items.find((x: { id: string }) => x.id === cid).link).toEqual({
      status: 'accepted',
      account: { id: friend.id, name: 'Friend F', photoUrl: null },
    });
    const conf = await call(app, c.token).post(`/v1/sos/contacts/${cid}/confirm-link`, {
      confirm: true,
    });
    expect(conf.body).toMatchObject({ appUser: true, link: { status: 'confirmed' } });

    const id = await raiseActive(c);
    expect(
      pushes.some((p) => p.data.type === 'sos.contact_alert' && p.data.incidentId === id),
    ).toBe(true);
    expect(await canJoin('sos', friend.id, id)).toBe(true);
    const view = await call(app, friend.token).get(`/v1/sos/${id}`);
    expect(view.body.incident).toMatchObject({ myRole: 'contact', note: null, chatThreadId: null });
    expect(view.body.incident.lastLocation).toMatchObject({ lat: LOC.lat });
    const ev = await db
      .selectFrom('sos_events')
      .select('data')
      .where('incident_id', '=', id)
      .where('type', '=', 'contacts_alerted')
      .executeTakeFirstOrThrow();
    expect(ev.data).toEqual({ pushed: 1, smsPending: 1 });

    // leaving the link stops it
    await call(app, friend.token).post(`/v1/sos/contact-invites/${cid}/decline`);
    expect(await canJoin('sos', friend.id, id)).toBe(false);
  });

  it('changing the phone resets the link', async () => {
    const c = await person(app, 'client');
    const friend = await person(app, 'client');
    const contact = await call(app, c.token).post('/v1/sos/contacts', {
      name: 'F',
      phone: friend.phone.slice(3),
    });
    await call(app, c.token).post(`/v1/sos/contacts/${contact.body.id}/invite`);
    const p = await call(app, c.token).patch(`/v1/sos/contacts/${contact.body.id}`, {
      phone: '9000000002',
    });
    expect(p.body.link.status).toBe('none');
    expect((await call(app, friend.token).get('/v1/sos/contact-invites')).body.items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('admin', () => {
  it('list + view (audited) + close; verifier → 403; 401', async () => {
    const mod = await signedInAdmin(app, ['moderator']);
    const ver = await signedInAdmin(app, ['verifier']);
    const c = await person(app, 'client');
    const id = await raiseActive(c, { note: 'secret note' });
    const list = await request(app).get('/v1/admin/sos?status=open').set(bearer(mod.accessToken));
    expect(list.body.items).toMatchObject([
      { id, status: 'active', raisedBy: { id: c.id }, falseAlertReported: false },
    ]);
    expect((await request(app).get('/v1/admin/sos').set(bearer(ver.accessToken))).status).toBe(403);
    expect((await request(app).get('/v1/admin/sos')).status).toBe(401);
    const view = await request(app).get(`/v1/admin/sos/${id}`).set(bearer(mod.accessToken));
    expect(view.body).toMatchObject({ id, note: 'secret note', location: { lat: LOC.lat } });
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', id)
      .execute();
    expect(audit.map((a) => a.action)).toContain('sos.view');
    const close = await request(app)
      .post(`/v1/admin/sos/${id}/close`)
      .set(bearer(mod.accessToken))
      .send({ reason: 'Checked by phone' });
    expect(close.body).toMatchObject({ status: 'resolved', resolution: 'admin_closed' });
    expect(
      (
        await request(app)
          .post(`/v1/admin/sos/${id}/close`)
          .set(bearer(mod.accessToken))
          .send({ reason: 'again' })
      ).status,
    ).toBe(409);
    expect(
      (await request(app).get(`/v1/admin/sos/${randomUUID()}`).set(bearer(mod.accessToken))).status,
    ).toBe(404);
  });

  it('false alert confirm → cooldown; 2 in 90 days → SOS suspended; dismiss; unsuspend', async () => {
    const sup = await signedInAdmin(app, ['super']);
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const review = (id: string, decision: string) =>
      request(app)
        .post(`/v1/admin/sos/${id}/false-alert/review`)
        .set(bearer(sup.accessToken))
        .send({ decision });

    const id1 = await raiseActive(c);
    await call(app, a.token).post(`/v1/sos/${id1}/false-alert`, {});
    const r1 = await review(id1, 'confirm');
    expect(r1.body).toMatchObject({ status: 'false_alert', requesterSuspended: false });
    expect(
      (
        await db
          .selectFrom('reports')
          .select('status')
          .where('target_id', '=', id1)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('actioned');
    const blocked = await call(app, c.token).post('/v1/sos', { location: LOC });
    expect(blocked.body.error.code).toBe('SOS_COOLDOWN');

    await db
      .updateTable('sos_settings')
      .set({ cooldown_until: null })
      .where('user_id', '=', c.id)
      .execute();
    const id2 = await raiseActive(c);
    const dismissed = await raiseActive(await person(app, 'client'));
    expect((await review(dismissed, 'dismiss')).body.status).toBe('active');
    const r2 = await review(id2, 'confirm');
    expect(r2.body.requesterSuspended).toBe(true);
    expect((await call(app, c.token).post('/v1/sos', { location: LOC })).body.error.code).toBe(
      'SOS_SUSPENDED',
    );
    const un = await request(app)
      .post(`/v1/admin/users/${c.id}/sos-unsuspend`)
      .set(bearer(sup.accessToken))
      .send({ reason: 'Spoke to them' });
    expect(un.body).toMatchObject({ sosSuspendedAt: null, cooldownUntil: null });
    const sus = await request(app)
      .post(`/v1/admin/users/${c.id}/sos-suspend`)
      .set(bearer(sup.accessToken))
      .send({ reason: 'Abuse' });
    expect(sus.body.sosSuspendedAt).toEqual(expect.any(String));
    const actions = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('actor_id', '=', sup.id)
      .execute();
    expect(actions.map((x) => x.action)).toEqual(
      expect.arrayContaining([
        'sos.false_alert.confirm',
        'sos.false_alert.dismiss',
        'sos.unsuspend',
        'sos.suspend',
      ]),
    );
  });
});

// ---------------------------------------------------------------------------------------------
describe('retention', () => {
  it('account purge keeps an ANONYMOUS summary; incident, note, chat, trail are gone', async () => {
    const courtId = (
      await db
        .insertInto('courts')
        .values({
          name: 'District Court Pune',
          kind: 'district_court',
          district: 'Pune',
          state: 'Maharashtra',
          location: sql<string>`ST_SetSRID(ST_MakePoint(73.85, 18.53), 4326)::geography`,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    const c = await person(app, 'client', 'Purge Me');
    const a = await responder(app, northKm(1));
    const id = await raiseActive(c, { note: 'private note' });
    await call(app, a.token).post(`/v1/sos/${id}/accept`);
    await call(app, c.token).post(`/v1/sos/${id}/location`, { points: [LOC] });
    const start = await call(app, c.token).post(`/v1/sos/${id}/calls`, {});
    await call(app, a.token).post(`/v1/sos/${id}/calls/${start.body.callId}/answer`);
    await db
      .updateTable('sos_calls')
      .set({ answered_at: sql<Date>`now() - interval '90 seconds'` })
      .execute();
    await call(app, a.token).post(`/v1/sos/${id}/status`, { status: 'reached', location: LOC });
    await call(app, c.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    const code = (await incidentRow(id)).code;

    await db
      .updateTable('users')
      .set({ deletion_requested_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', c.id)
      .execute();
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });

    expect(
      await db.selectFrom('sos_incidents').select('id').where('id', '=', id).execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('sos_location_points')
        .select('id')
        .where('incident_id', '=', id)
        .execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom('chat_threads').select('id').where('sos_incident_id', '=', id).execute(),
    ).toEqual([]);
    const summary = await db
      .selectFrom('sos_incident_summaries')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(summary).toMatchObject({
      incident_code: code,
      category: 'A',
      raised_role: 'client',
      final_status: 'resolved',
      resolution: 'marked_safe',
      responders_notified: 1,
      responders_accepted: 1,
      responders_reached: 1,
      calls_count: 1,
      calls_answered: 1,
      area: 'Pune, Maharashtra',
      false_alert: false,
    });
    expect(summary.calls_total_sec).toBeGreaterThanOrEqual(89);
    expect(summary.keep_until.getUTCFullYear() - summary.raised_at.getUTCFullYear()).toBe(7);
    const text = JSON.stringify(summary);
    expect(text).not.toContain(c.id);
    expect(text).not.toContain(a.id);
    expect(text).not.toMatch(/Purge Me|private note|18\.52|73\.86/);
    expect(courtId).toEqual(expect.any(String));
    // the responder's own data is untouched
    expect((await call(app, a.token).get('/v1/advocates/me')).status).toBe(200);
  });

  it('retention.sos job: report mode counts, delete mode deletes old points / summaries', async () => {
    const c = await person(app, 'client');
    const id = await raiseActive(c);
    await db
      .insertInto('sos_location_points')
      .values({
        incident_id: id,
        user_id: c.id,
        location: sql<string>`ST_SetSRID(ST_MakePoint(73.86, 18.52), 4326)::geography`,
        recorded_at: sql<Date>`now() - interval '91 days'`,
      })
      .execute();
    await db
      .insertInto('sos_incident_summaries')
      .values({
        incident_code: 'SOS-2018-000001',
        category: 'A',
        final_status: 'resolved',
        raised_at: new Date('2018-01-01'),
        keep_until: new Date('2025-01-01'),
      })
      .execute();
    const job = PERIODIC_JOBS.find((j) => j.name === 'retention.sos')!;
    expect(await job.run('report')).toEqual({ wouldDeletePoints: 1, wouldDeleteSummaries: 1 });
    expect(await job.run('delete')).toEqual({ deletedPoints: 1, deletedSummaries: 1 });
  });
});

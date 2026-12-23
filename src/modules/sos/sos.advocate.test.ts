import { TokenVerifier } from 'livekit-server-sdk';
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
  type Person,
} from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { SOS } from '../../config/sos.js';
import { db } from '../../db/kysely.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import type { PushMessage } from '../../lib/providers/types.js';
import { createLivekitProvider, type LivekitRooms } from '../../lib/providers/video-livekit.js';
import { setVideoProviderForTests } from '../../lib/providers/video.js';
import { processLive } from './sos.alerting.js';
import { onSosEmit } from './sos.realtime.js';

/** 11a: advocates can raise SOS (advocate → nearby advocates), plans/11a-advocate-sos.md. */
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
afterAll(() => {
  setPushProviderForTests(null);
  setVideoProviderForTests(null);
});
beforeEach(async () => {
  await resetState();
  pushes.length = 0;
  emits.length = 0;
  setVideoProviderForTests(null);
});

const LOC = { lat: PUNE.lat, lng: PUNE.lng, accuracyM: 15 };

async function raise(p: Person, at = LOC) {
  const res = await call(app, p.token).post('/v1/sos', { category: 'A', location: at });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.incident.id as string;
}
async function raiseActive(p: Person, at = LOC) {
  const id = await raise(p, at);
  expect((await call(app, p.token).post(`/v1/sos/${id}/send-now`)).status).toBe(200);
  return id;
}
const alertedIds = async (incidentId: string) =>
  (
    await db
      .selectFrom('sos_responders')
      .select('advocate_id')
      .where('incident_id', '=', incidentId)
      .execute()
  ).map((r) => r.advocate_id);
const incomingPushes = (incidentId: string) =>
  pushes.filter((m) => m.data.type === 'sos.incoming' && m.data.incidentId === incidentId);

describe('11a advocate raises SOS', () => {
  it('raise roles default to client + advocate', () => {
    expect([...SOS.raiseRoles].sort()).toEqual(['advocate', 'client']);
  });

  it('verified advocate raises → nearby advocates alerted (requesterType advocate), never themself, not far ones', async () => {
    const a1 = await responder(app, PUNE, { name: 'Adv Raiser' });
    const a2 = await responder(app, northKm(1));
    const a3 = await responder(app, northKm(1.5));
    const far = await responder(app, northKm(40));
    const res = await call(app, a1.token).post('/v1/sos', { category: 'A', location: LOC });
    expect(res.status).toBe(201);
    expect(res.body.incident).toMatchObject({ requesterType: 'advocate', myRole: 'requester' });
    expect(res.body.preview.advocatesInRange).toBe(2); // not themself
    const id = res.body.incident.id as string;
    await call(app, a1.token).post(`/v1/sos/${id}/send-now`);

    const ids = await alertedIds(id);
    expect(ids.sort()).toEqual([a2.id, a3.id].sort());
    expect(ids).not.toContain(a1.id);
    expect(ids).not.toContain(far.id);

    const rt = emits.find((e) => e.event === 'sos:incoming' && e.rooms.includes(`user:${a2.id}`));
    expect(rt!.data).toMatchObject({ incidentId: id, requesterType: 'advocate' });
    expect(JSON.stringify(rt!.data)).not.toMatch(/lat|lng|Adv Raiser/);
    const p = incomingPushes(id)[0]!;
    expect(p.title).toBe('SOS nearby · Advocate');
    expect(`${p.title} ${p.body}`).not.toContain('Adv Raiser');
    expect(p.data.requesterType).toBe('advocate');

    const brief = await call(app, a2.token).get(`/v1/sos/${id}/brief`);
    expect(brief.body).toMatchObject({ incidentId: id, requesterType: 'advocate' });
    expect(JSON.stringify(brief.body)).not.toMatch(/lat|lng|Adv Raiser|addressText/);
    const inc = await call(app, a3.token).get('/v1/sos/incoming');
    expect(inc.body.items).toMatchObject([{ incidentId: id, requesterType: 'advocate' }]);
  });

  it('unverified advocate can raise too; client raise unchanged (requesterType client, plain title)', async () => {
    const u = await person(app, 'advocate', 'Adv Pending');
    const a2 = await responder(app, northKm(1));
    const id = await raiseActive(u);
    expect(await alertedIds(id)).toEqual([a2.id]);
    await call(app, u.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });

    const c = await person(app, 'client');
    const cid = await raiseActive(c);
    const view = await call(app, c.token).get(`/v1/sos/${cid}`);
    expect(view.body.incident.requesterType).toBe('client');
    const p = incomingPushes(cid)[0]!;
    expect(p.title).toBe('SOS nearby');
    expect(p.data.requesterType).toBe('client');
    const brief = await call(app, a2.token).get(`/v1/sos/${cid}/brief`);
    expect(brief.body.requesterType).toBe('client');
  });

  it('own open SOS: no alerts, empty /incoming, accept → 409 SOS_OWN_ACTIVE; after it ends all is back', async () => {
    const a1 = await responder(app, PUNE);
    const a3 = await responder(app, northKm(1));
    const own = await raiseActive(a1);
    const other = await raiseActive(a3, { lat: PUNE.lat + 0.001, lng: PUNE.lng, accuracyM: 15 });
    expect(await alertedIds(other)).not.toContain(a1.id);
    // not alerted, but still the clear error (not 404)
    const notAlerted = await call(app, a1.token).post(`/v1/sos/${other}/accept`);
    expect(notAlerted.status).toBe(409);
    expect(notAlerted.body.error.code).toBe('SOS_OWN_ACTIVE');

    // already alerted before raising: the alert is hidden and accept refused
    const b = await responder(app, northKm(2));
    const third = await raiseActive(await person(app, 'client'));
    expect(await alertedIds(third)).toContain(b.id);
    const bRaise = await call(app, b.token).post('/v1/sos', {
      category: 'A',
      location: LOC,
      countdownSec: 15,
    });
    expect(bRaise.status).toBe(201);
    expect((await call(app, b.token).get('/v1/sos/incoming')).body.items).toEqual([]);
    const acc = await call(app, b.token).post(`/v1/sos/${third}/accept`);
    expect(acc.status).toBe(409);
    expect(acc.body.error.code).toBe('SOS_OWN_ACTIVE');
    // no repeat pushes to them meanwhile
    await db
      .updateTable('sos_responders')
      .set({ last_push_at: new Date(Date.now() - 60_000) })
      .where('incident_id', '=', third)
      .execute();
    const before = incomingPushes(third).length;
    await processLive(third);
    expect(incomingPushes(third).length).toBe(before);

    // own SOS ends → can accept again
    await call(app, a1.token).post(`/v1/sos/${own}/resolve`, { resolution: 'marked_safe' });
    const bOwn = bRaise.body.incident.id as string;
    expect((await call(app, b.token).post(`/v1/sos/${bOwn}/cancel`, {})).status).toBe(204);
    expect((await call(app, b.token).post(`/v1/sos/${third}/accept`)).status).toBe(200);
  });

  it('an accepted responder can raise their own SOS; stays accepted and can still update status', async () => {
    const c = await person(app, 'client');
    const a = await responder(app, northKm(1));
    const id = await raiseActive(c);
    expect((await call(app, a.token).post(`/v1/sos/${id}/accept`)).status).toBe(200);
    const mine = await raise(a, { lat: PUNE.lat + 0.01, lng: PUNE.lng, accuracyM: 15 });
    expect(mine).toEqual(expect.any(String));
    const row = await db
      .selectFrom('sos_responders')
      .select('status')
      .where('incident_id', '=', id)
      .where('advocate_id', '=', a.id)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe('accepted');
    const otw = await call(app, a.token).post(`/v1/sos/${id}/status`, { status: 'on_the_way' });
    expect(otw.status).toBe(200);
  });

  it('abuse limits apply: 3 per 24 h, suspension', async () => {
    const a = await person(app, 'advocate');
    for (let k = 0; k < SOS.perDayLimit; k += 1) {
      const id = await raiseActive(a);
      await call(app, a.token).post(`/v1/sos/${id}/resolve`, { resolution: 'marked_safe' });
    }
    const fourth = await call(app, a.token).post('/v1/sos', { location: LOC });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe('SOS_LIMIT_REACHED');
    await db
      .insertInto('sos_settings')
      .values({ user_id: a.id, sos_suspended_at: new Date() })
      .onConflict((oc) => oc.column('user_id').doUpdateSet({ sos_suspended_at: new Date() }))
      .execute();
    const s = await call(app, a.token).post('/v1/sos', { location: LOC });
    expect(s.status).toBe(403);
    expect(s.body.error.code).toBe('SOS_SUSPENDED');
  });

  it('test / real isolation: a test advocate raiser alerts only test advocates', async () => {
    const t = await responder(app, PUNE);
    const tPeer = await responder(app, northKm(1));
    const real = await responder(app, northKm(1.2));
    await db
      .updateTable('users')
      .set({ is_test_account: true })
      .where('id', 'in', [t.id, tPeer.id])
      .execute();
    const id = await raiseActive(t);
    expect(await alertedIds(id)).toEqual([tPeer.id]);
    expect(await alertedIds(id)).not.toContain(real.id);
  });

  it('history role=raised + stats for an advocate; admin list/view show requesterType + filter', async () => {
    const a1 = await responder(app, PUNE);
    const a2 = await responder(app, northKm(1));
    const id = await raiseActive(a1);
    const c = await person(app, 'client');
    const cid = await raiseActive(c, { lat: PUNE.lat + 0.002, lng: PUNE.lng, accuracyM: 15 });
    const h = await call(app, a1.token).get('/v1/sos/history?role=raised');
    expect(h.status).toBe(200);
    expect(h.body.items.map((x: { id: string }) => x.id)).toEqual([id]);
    expect(h.body.stats).toBeDefined();
    expect((await call(app, a2.token).get('/v1/sos/history?role=responded')).status).toBe(200);

    const mod = await signedInAdmin(app, ['moderator']);
    const all = await request(app).get('/v1/admin/sos').set(bearer(mod.accessToken));
    const types = Object.fromEntries(
      all.body.items.map((x: { id: string; requesterType: string }) => [x.id, x.requesterType]),
    );
    expect(types).toEqual({ [id]: 'advocate', [cid]: 'client' });
    const advOnly = await request(app)
      .get('/v1/admin/sos?requesterType=advocate')
      .set(bearer(mod.accessToken));
    expect(advOnly.body.items.map((x: { id: string }) => x.id)).toEqual([id]);
    const clientOnly = await request(app)
      .get('/v1/admin/sos?requesterType=client')
      .set(bearer(mod.accessToken));
    expect(clientOnly.body.items.map((x: { id: string }) => x.id)).toEqual([cid]);
    const bad = await request(app)
      .get('/v1/admin/sos?requesterType=police')
      .set(bearer(mod.accessToken));
    expect(bad.status).toBe(400);
    const view = await request(app).get(`/v1/admin/sos/${id}`).set(bearer(mod.accessToken));
    expect(view.body).toMatchObject({ requesterType: 'advocate', raisedBy: { role: 'advocate' } });
  });

  it('trusted contacts work for an advocate raiser', async () => {
    const a = await person(app, 'advocate', 'Adv R');
    const friend = await person(app, 'client', 'Friend F');
    const contact = await call(app, a.token).post('/v1/sos/contacts', {
      name: 'F',
      phone: friend.phone.slice(3),
    });
    expect(contact.status).toBe(201);
    const cid = contact.body.id as string;
    expect((await call(app, a.token).post(`/v1/sos/contacts/${cid}/invite`)).status).toBe(200);
    expect(
      (await call(app, friend.token).post(`/v1/sos/contact-invites/${cid}/accept`)).status,
    ).toBe(200);
    const conf = await call(app, a.token).post(`/v1/sos/contacts/${cid}/confirm-link`, {
      confirm: true,
    });
    expect(conf.body).toMatchObject({ link: { status: 'confirmed' } });
    const id = await raiseActive(a);
    expect(
      pushes.some((p) => p.data.type === 'sos.contact_alert' && p.data.incidentId === id),
    ).toBe(true);
    const seen = await call(app, friend.token).get(`/v1/sos/${id}`);
    expect(seen.body.incident).toMatchObject({ myRole: 'contact', requesterType: 'advocate' });
  });

  it('video call advocate ↔ advocate (LiveKit mocked): token only on answer, only for the two', async () => {
    const KEY = 'APItestkey11a';
    const SECRET = 'test-secret-for-11a-at-least-32-chars-long';
    const rooms = {
      listRooms: vi.fn(async () => []),
      createRoom: vi.fn(async () => ({})),
      deleteRoom: vi.fn(async () => undefined),
    } satisfies LivekitRooms;
    setVideoProviderForTests(
      createLivekitProvider({ url: 'wss://lk.test', apiKey: KEY, apiSecret: SECRET }, rooms),
    );
    const a1 = await responder(app, PUNE);
    const a2 = await responder(app, northKm(1));
    const a3 = await responder(app, northKm(1.5));
    const id = await raiseActive(a1);
    expect((await call(app, a2.token).post(`/v1/sos/${id}/accept`)).status).toBe(200);
    const start = await call(app, a2.token).post(`/v1/sos/${id}/calls`, { calleeId: a1.id });
    expect(start.status).toBe(201);
    expect(start.body.providerData).toBeNull();
    const callId = start.body.callId as string;
    expect((await call(app, a3.token).get(`/v1/sos/${id}/calls/${callId}`)).status).toBe(404);
    const ans = await call(app, a1.token).post(`/v1/sos/${id}/calls/${callId}/answer`);
    expect(ans.status).toBe(200);
    const claims = await new TokenVerifier(KEY, SECRET).verify(ans.body.providerData.token);
    expect(claims.sub).toBe(a1.id);
    const answered = emits.find((e) => e.event === 'sos:call:answered')!;
    expect(answered.rooms).toEqual([`user:${a2.id}`]);
  });

  it('401 not signed in; admin role filter needs admin (401)', async () => {
    expect((await request(app).post('/v1/sos').send({ location: LOC })).status).toBe(401);
    expect((await request(app).get('/v1/admin/sos?requesterType=advocate')).status).toBe(401);
  });
});

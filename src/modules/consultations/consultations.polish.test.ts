import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';

/** Module 15 polish: closing / deleting a lead ends the request; referral guard; client.account. */
const app = createApp();

beforeEach(async () => {
  await resetState();
});

const api = (token: string) => ({
  get: (path: string) => request(app).get(path).set(bearer(token)),
  post: (path: string, body?: object) =>
    request(app)
      .post(path)
      .set(bearer(token))
      .send(body ?? {}),
  del: (path: string) => request(app).delete(path).set(bearer(token)),
});

async function client(name = 'Client Person') {
  const p = await person(app, 'client', name);
  return { id: p.id, api: api(p.token) };
}
async function advocate(name = 'Adv Person') {
  const p = await person(app, 'advocate', name);
  await setAdvocateStatus(p.id, 'verified');
  return { id: p.id, api: api(p.token) };
}

const inDays = (d: number) => new Date(Date.now() + d * 24 * 3600_000).toISOString();
const SLOT = { startsAt: inDays(2), durationMin: 30, mode: 'call' };

type State = 'pending' | 'proposed' | 'booked' | 'accepted';
async function setup(state: State) {
  const a = await advocate();
  const c = await client();
  const r = await c.api.post('/v1/consultations', {
    advocateId: a.id,
    matterType: 'property',
    description: 'Boundary dispute with my neighbour about the wall.',
    preferredMode: 'call',
  });
  expect(r.status).toBe(201);
  const id = r.body.id as string;
  if (state === 'proposed') await a.api.post(`/v1/consultations/${id}/propose`, SLOT);
  if (state === 'booked') await a.api.post(`/v1/consultations/${id}/accept`, SLOT);
  if (state === 'accepted') await a.api.post(`/v1/consultations/${id}/accept`, {});
  const lead = await db
    .selectFrom('leads')
    .select('id')
    .where('consultation_request_id', '=', id)
    .executeTakeFirstOrThrow();
  return { a, c, id, leadId: lead.id };
}

const requestRow = (id: string) =>
  db.selectFrom('consultation_requests').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const pushes = async (userId: string, type: string) =>
  (
    await db
      .selectFrom('notifications')
      .select(['type', 'title', 'body', 'data'])
      .where('user_id', '=', userId)
      .execute()
  ).filter((n) => n.type === type);
const pendingReminders = () =>
  db.selectFrom('reminders').select('id').where('status', '=', 'pending').execute();
const diary = (advocateId: string) =>
  db.selectFrom('diary_events').select('id').where('advocate_id', '=', advocateId).execute();

const CLOSE = { stage: 'closed', reason: 'not_a_fit' };
const ways = [
  [
    'close',
    (x: Awaited<ReturnType<typeof setup>>) => x.a.api.post(`/v1/leads/${x.leadId}/stage`, CLOSE),
    200,
  ],
  ['delete', (x: Awaited<ReturnType<typeof setup>>) => x.a.api.del(`/v1/leads/${x.leadId}`), 204],
] as const;

describe.each(ways)('%s a lead with a live request', (_name, act, ok) => {
  it.each(['pending', 'proposed'] as const)(
    '%s → declined by the advocate, client told',
    async (state) => {
      const x = await setup(state);
      expect((await act(x)).status).toBe(ok);
      expect(await requestRow(x.id)).toMatchObject({
        status: 'declined',
        ended_by: 'advocate',
        expires_at: null,
        decline_reason: null,
      });
      const [push, ...more] = await pushes(x.c.id, 'consultation.declined');
      expect(more).toEqual([]);
      expect(push!.data).toEqual({ consultationId: x.id });
      expect(JSON.stringify(push)).not.toMatch(/fit|neighbour/i); // never the close reason
      const seen = await x.c.api.get(`/v1/consultations/${x.id}`);
      expect(seen.body).toMatchObject({ status: 'declined', declineReason: null, endReason: null });
    },
  );

  it('booked → cancelled by the advocate; diary event + all reminders removed; client told', async () => {
    const x = await setup('booked');
    expect(await diary(x.a.id)).toHaveLength(1);
    expect((await pendingReminders()).length).toBeGreaterThan(1);
    // an open reschedule proposal goes too
    await x.c.api.post(`/v1/consultations/${x.id}/reschedule`, { startsAt: inDays(3) });

    expect((await act(x)).status).toBe(ok);
    expect(await requestRow(x.id)).toMatchObject({
      status: 'cancelled',
      ended_by: 'advocate',
      reschedule_starts_at: null,
    });
    expect(await diary(x.a.id)).toEqual([]);
    expect(await pendingReminders()).toEqual([]);
    expect(await pushes(x.c.id, 'consultation.cancelled')).toHaveLength(1);
  });

  it('accepted without a time → cancelled', async () => {
    const x = await setup('accepted');
    expect((await act(x)).status).toBe(ok);
    expect((await requestRow(x.id)).status).toBe('cancelled');
  });

  it('a booked time that already started is left for complete / no-show', async () => {
    const x = await setup('booked');
    await db
      .updateTable('consultation_requests')
      .set({ starts_at: sql<Date>`now() - interval '5 minutes'` })
      .where('id', '=', x.id)
      .execute();
    expect((await act(x)).status).toBe(ok);
    expect((await requestRow(x.id)).status).toBe('accepted');
    expect(await pushes(x.c.id, 'consultation.cancelled')).toEqual([]);
    expect((await x.a.api.post(`/v1/consultations/${x.id}/complete`)).status).toBe(200);
  });

  it('an already ended request is untouched', async () => {
    const x = await setup('booked');
    await x.c.api.post(`/v1/consultations/${x.id}/cancel`);
    const before = await requestRow(x.id);
    expect((await act(x)).status).toBe(ok);
    expect(await requestRow(x.id)).toEqual(before);
    expect(await pushes(x.c.id, 'consultation.cancelled')).toEqual([]);
  });

  it('blocked pair: the request ends, the client gets no push', async () => {
    const x = await setup('pending');
    expect((await x.c.api.post(`/v1/users/${x.a.id}/block`)).status).toBeLessThan(300);
    expect((await act(x)).status).toBe(ok);
    expect((await requestRow(x.id)).status).toBe('declined');
    expect(await pushes(x.c.id, 'consultation.declined')).toEqual([]);
  });

  it("another advocate's lead → 404 and nothing changes", async () => {
    const x = await setup('pending');
    const other = await advocate('Adv Other');
    expect((await act({ ...x, a: other })).status).toBe(404);
    expect((await requestRow(x.id)).status).toBe('pending');
  });
});

describe('after closing', () => {
  it('the lead is closed with its own reason, the booked time cleared, the timeline says why', async () => {
    const x = await setup('booked');
    const res = await x.a.api.post(`/v1/leads/${x.leadId}/stage`, CLOSE);
    expect(res.body).toMatchObject({
      stage: 'closed',
      closedReason: 'not_a_fit',
      consultationAt: null,
      consultationMode: null,
    });
    const detail = await x.a.api.get(`/v1/leads/${x.leadId}`);
    const kinds = detail.body.activities.map((a: { kind: string }) => a.kind);
    expect(kinds.slice(0, 2).sort()).toEqual(['closed', 'note']);
  });

  it('reopening or restoring the lead does not bring the request back', async () => {
    const x = await setup('pending');
    await x.a.api.post(`/v1/leads/${x.leadId}/stage`, CLOSE);
    await x.a.api.post(`/v1/leads/${x.leadId}/stage`, { stage: 'contacted' });
    expect((await requestRow(x.id)).status).toBe('declined');
  });
});

describe('refer a lead with a live request', () => {
  it.each(['pending', 'proposed', 'booked'] as const)(
    '%s → 409, nothing changes',
    async (state) => {
      const x = await setup(state);
      const target = await advocate('Adv Target');
      const before = await requestRow(x.id);
      const res = await x.a.api.post(`/v1/leads/${x.leadId}/refer`, { advocateId: target.id });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LEAD_HAS_CONSULTATION');
      expect(res.body.error.details).toEqual({ consultationId: x.id, status: before.status });
      expect(await requestRow(x.id)).toEqual(before);
      const copies = await db
        .selectFrom('leads')
        .select('id')
        .where('advocate_id', '=', target.id)
        .execute();
      expect(copies).toEqual([]);
    },
  );

  it('once the request has ended the lead can be referred', async () => {
    const x = await setup('booked');
    const target = await advocate('Adv Target');
    await x.a.api.post(`/v1/consultations/${x.id}/cancel`);
    const res = await x.a.api.post(`/v1/leads/${x.leadId}/refer`, { advocateId: target.id });
    expect(res.status).toBe(200);
  });
});

describe('case detail: client.account', () => {
  it('linked → id, name, photo only, with the shared flag; unlinked → null', async () => {
    const x = await setup('accepted');
    const u = await db
      .selectFrom('users')
      .select(['email', 'phone_e164'])
      .where('id', '=', x.c.id)
      .executeTakeFirstOrThrow();
    const conv = await x.a.api.post(`/v1/leads/${x.leadId}/convert`, { title: 'A v. B' });
    const path = `/v1/cases/${conv.body.caseId}`;
    const linked = await x.a.api.get(path);
    expect(linked.body.client.account).toEqual({
      id: x.c.id,
      name: 'Client Person',
      photoUrl: null,
    });
    expect(linked.body.client.linked).toBe(true);
    expect(linked.body.sharedWithClient).toBe(true);
    const text = JSON.stringify(linked.body);
    for (const secret of [u.email, u.phone_e164]) if (secret) expect(text).not.toContain(secret);

    expect((await x.a.api.del(`${path}/client-link`)).status).toBe(204);
    const after = await x.a.api.get(path);
    expect(after.body.client).toMatchObject({ linked: false, account: null });
  });

  it('a case with a typed client and no account → account null', async () => {
    const a = await advocate();
    const made = await a.api.post('/v1/cases', {
      title: 'A v. B',
      type: 'civil',
      client: { name: 'Walk-in', phone: '9876543210' },
    });
    const detail = await a.api.get(`/v1/cases/${made.body.id}`);
    expect(detail.body.client).toMatchObject({ name: 'Walk-in', linked: false, account: null });
  });
});

describe('late booking reminders', () => {
  const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
  const book = async (startsAt: string) => {
    const x = await setup('pending');
    const res = await x.a.api.post(`/v1/consultations/${x.id}/accept`, { ...SLOT, startsAt });
    expect(res.status).toBe(200);
    return db
      .selectFrom('reminders')
      .select(['data', 'fire_at'])
      .where('source_type', '=', 'consultation')
      .where('source_id', '=', x.id)
      .execute();
  };
  const slots = (rows: { data: unknown }[]) => rows.map((r) => (r.data as { slot: string }).slot);

  it('starts in 40 min → no 1 h reminder; in 90 min → one, never in the past', async () => {
    expect(slots(await book(at(40)))).not.toContain('hour_before');
    await resetState();
    const rows = await book(at(90));
    expect(slots(rows)).toContain('hour_before');
    for (const r of rows) expect(new Date(r.fire_at).getTime()).toBeGreaterThan(Date.now());
  });
});

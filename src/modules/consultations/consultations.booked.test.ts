import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { istDateTimeToUtc } from '../../lib/istDate.js';
import { clientReminderTimes } from './consultations.service.js';

/** Module 15b: reschedule, cancel, complete, no-show; diary + client reminders. */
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
});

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

/** A booked consultation: requested, accepted with a time 2 days ahead. */
async function booked(startsAt = inDays(2)) {
  const a = await advocate();
  const c = await client();
  const r = await c.api.post('/v1/consultations', {
    advocateId: a.id,
    matterType: 'property',
    description: 'Boundary dispute with my neighbour about the wall.',
    preferredMode: 'call',
  });
  if (r.status !== 201) throw new Error(`request ${r.status}`);
  const acc = await a.api.post(`/v1/consultations/${r.body.id}/accept`, {
    startsAt,
    durationMin: 30,
    mode: 'call',
  });
  if (acc.status !== 200) throw new Error(`accept ${acc.status}: ${JSON.stringify(acc.body)}`);
  return { a, c, id: r.body.id as string, startsAt };
}

const leadOf = (id: string) =>
  db
    .selectFrom('leads')
    .selectAll()
    .where('consultation_request_id', '=', id)
    .executeTakeFirstOrThrow();

const events = (advocateId: string) =>
  db.selectFrom('diary_events').selectAll().where('advocate_id', '=', advocateId).execute();

const clientReminders = (id: string) =>
  db
    .selectFrom('reminders')
    .select(['user_id', 'type', 'fire_at', 'data', 'status'])
    .where('source_type', '=', 'consultation')
    .where('source_id', '=', id)
    .orderBy('fire_at')
    .execute();

const pendingClientReminders = async (id: string) =>
  (await clientReminders(id)).filter((r) => r.status === 'pending');

const eventReminders = (eventId: string) =>
  db
    .selectFrom('reminders')
    .select(['fire_at', 'status'])
    .where('source_type', '=', 'diary_event')
    .where('source_id', '=', eventId)
    .where('status', '=', 'pending')
    .execute();

const bell = (userId: string) =>
  db
    .selectFrom('notifications')
    .select(['type', 'title', 'body', 'data', 'deep_link'])
    .where('user_id', '=', userId)
    .orderBy('created_at')
    .execute();

async function startPassed(id: string) {
  await db
    .updateTable('consultation_requests')
    .set({ starts_at: sql<Date>`now() - interval '5 minutes'` })
    .where('id', '=', id)
    .execute();
}

const conflict = (res: request.Response, code: string) => {
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe(code);
  expect(Array.isArray(res.body.error.details.allowed)).toBe(true);
};

// --- reminders ---------------------------------------------------------------------------------
describe('client reminder times', () => {
  it('19:00 IST the evening before + 1 h before', () => {
    const now = new Date('2026-12-17T06:00:00.000Z');
    const start = istDateTimeToUtc('2026-12-20', '11:00');
    expect(clientReminderTimes(start, now)).toEqual([
      { fireAt: istDateTimeToUtc('2026-12-19', '19:00'), slot: 'evening_before' },
      { fireAt: new Date(start.getTime() - 3600_000), slot: 'hour_before' },
    ]);
  });

  it('past times are dropped; a start less than 65 min away gets no 1 h reminder', () => {
    const now = new Date('2026-12-17T06:00:00.000Z');
    const soon = new Date(now.getTime() + 20 * 60_000);
    expect(clientReminderTimes(soon, now)).toEqual([]);
    expect(clientReminderTimes(new Date(now.getTime() + 64 * 60_000), now)).toEqual([]);
    expect(clientReminderTimes(new Date(now.getTime() + 65 * 60_000), now)).toEqual([
      { fireAt: new Date(now.getTime() + 5 * 60_000), slot: 'hour_before' },
    ]);
    expect(clientReminderTimes(new Date(now.getTime() + 60_000), now)).toEqual([]);
  });
});

// --- access ------------------------------------------------------------------------------------
describe('access', () => {
  const routes = [
    ['reschedule', { startsAt: inDays(3) }],
    ['reschedule/confirm', {}],
    ['reschedule/reject', {}],
    ['cancel', {}],
    ['complete', {}],
    ['no-show', {}],
  ] as const;

  it('401 without a token', async () => {
    for (const [path, body] of routes) {
      expect((await request(app).post(`/v1/consultations/${ID}/${path}`).send(body)).status).toBe(
        401,
      );
    }
  });

  it('another advocate / another client → 404 on every route; nothing changes', async () => {
    const { id } = await booked();
    const b = await advocate('Other');
    const c2 = await client('Other Client');
    for (const [path, body] of routes) {
      expect((await b.api.post(`/v1/consultations/${id}/${path}`, body)).status, path).toBe(404);
      if (path !== 'complete' && path !== 'no-show') {
        expect((await c2.api.post(`/v1/consultations/${id}/${path}`, body)).status, path).toBe(404);
      }
    }
    const row = await db
      .selectFrom('consultation_requests')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'accepted', reschedule_starts_at: null });
  });

  it('client → 403 on complete / no-show; unverified advocate → 403 ADVOCATE_NOT_VERIFIED', async () => {
    const { c, id } = await booked();
    expect((await c.api.post(`/v1/consultations/${id}/complete`)).status).toBe(403);
    expect((await c.api.post(`/v1/consultations/${id}/no-show`)).status).toBe(403);
    const u = await advocate('Pending', false);
    for (const path of ['reschedule', 'cancel', 'complete']) {
      const res = await u.api.post(`/v1/consultations/${ID}/${path}`, { startsAt: inDays(3) });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    }
  });

  it('blocked either way → 404', async () => {
    const { a, c, id } = await booked();
    await db.insertInto('blocks').values({ blocker_id: c.id, blocked_id: a.id }).execute();
    expect((await a.api.post(`/v1/consultations/${id}/cancel`)).status).toBe(404);
    expect((await c.api.post(`/v1/consultations/${id}/cancel`)).status).toBe(404);
  });

  it('validation errors', async () => {
    const { c, id } = await booked();
    const r1 = await c.api.post(`/v1/consultations/${id}/reschedule`, {
      startsAt: '2000-01-01T00:00:00Z',
      durationMin: 1,
      mode: 'chat',
      x: 1,
    });
    expect(r1.status).toBe(400);
    const paths = r1.body.error.details.fields.map((f: { path: string }) => f.path).sort();
    expect(paths).toEqual(expect.arrayContaining(['startsAt', 'durationMin', 'mode', 'x']));
    const r2 = await c.api.post(`/v1/consultations/${id}/cancel`, { reason: 'x'.repeat(201) });
    expect(r2.status).toBe(400);
  });
});

// --- booking: diary + reminders ------------------------------------------------------------------
describe('booked consultation: one diary event, client reminders', () => {
  it('accept with a time: one diary appointment (with its reminders) + client reminders', async () => {
    const { a, c, id, startsAt } = await booked();
    const ev = await events(a.id);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: 'appointment', duration_min: 30 });
    expect(new Date(ev[0]!.starts_at).toISOString()).toBe(startsAt);
    expect((await leadOf(id)).diary_event_id).toBe(ev[0]!.id);
    expect((await eventReminders(ev[0]!.id)).length).toBeGreaterThan(0);

    const rows = await pendingClientReminders(id);
    expect(rows.map((r) => r.user_id)).toEqual([c.id, c.id]);
    expect(rows.map((r) => r.type)).toEqual(['consultation.reminder', 'consultation.reminder']);
    expect(rows.map((r) => new Date(r.fire_at).toISOString())).toEqual(
      clientReminderTimes(new Date(startsAt)).map((t) => t.fireAt.toISOString()),
    );
    expect(rows.map((r) => (r.data as { slot: string }).slot)).toEqual([
      'evening_before',
      'hour_before',
    ]);
  });

  it('propose → confirm also books one event + client reminders', async () => {
    const a = await advocate();
    const c = await client();
    const r = await c.api.post('/v1/consultations', {
      advocateId: a.id,
      matterType: 'civil',
      description: 'Need advice on a tenancy notice.',
      preferredMode: 'call',
    });
    const t = inDays(3);
    await a.api.post(`/v1/consultations/${r.body.id}/propose`, {
      startsAt: t,
      durationMin: 45,
      mode: 'video',
    });
    expect(await events(a.id)).toHaveLength(0);
    expect(await pendingClientReminders(r.body.id)).toHaveLength(0);
    await c.api.post(`/v1/consultations/${r.body.id}/confirm`);
    expect(await events(a.id)).toHaveLength(1);
    expect(await pendingClientReminders(r.body.id)).toHaveLength(2);
  });

  it('a client reminder sends a consultation.reminder push with generic text', async () => {
    const { c, id } = await booked();
    await db
      .updateTable('reminders')
      .set({ fire_at: sql<Date>`now() - interval '1 minute'` })
      .where('source_type', '=', 'consultation')
      .where('source_id', '=', id)
      .where('data', '@>', sql<never>`'{"slot":"hour_before"}'::jsonb`)
      .execute();
    const { runRemindersTick } = await import('../../jobs/reminders.job.js');
    await runRemindersTick();
    const rows = (await bell(c.id)).filter((n) => n.type === 'consultation.reminder');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: 'Consultation soon',
      deep_link: `advo360://consultations/${id}`,
      data: { consultationId: id, slot: 'hour_before' },
    });
    const sent = await db
      .selectFrom('notification_deliveries as d')
      .innerJoin('notifications as n', 'n.id', 'd.notification_id')
      .select(['d.title', 'd.body'])
      .where('n.user_id', '=', c.id)
      .where('n.type', '=', 'consultation.reminder')
      .execute();
    for (const p of sent)
      expect(p).toEqual({ title: 'Consultation soon', body: 'Open Advo360 to see it.' });
  });
});

// --- reschedule --------------------------------------------------------------------------------
describe('reschedule', () => {
  it('client proposes → advocate confirms: the event and every reminder move; pushes', async () => {
    const { a, c, id, startsAt } = await booked();
    const [ev] = await events(a.id);
    const next = inDays(4);
    const p = await c.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: next });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({
      status: 'accepted',
      startsAt, // the booked time stays until confirmed
      reschedule: { startsAt: next, durationMin: 30, mode: 'call', proposedBy: 'client' },
    });
    // nothing moved yet
    expect(new Date((await events(a.id))[0]!.starts_at).toISOString()).toBe(startsAt);
    expect(await bell(a.id)).toContainEqual(
      expect.objectContaining({
        type: 'consultation.reschedule_proposed',
        data: { consultationId: id },
        deep_link: `advo360://consultations/${id}`,
      }),
    );

    const conf = await a.api.post(`/v1/consultations/${id}/reschedule/confirm`);
    expect(conf.status).toBe(200);
    expect(conf.body).toMatchObject({ status: 'accepted', startsAt: next, reschedule: null });
    const after = await events(a.id);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(ev!.id);
    expect(new Date(after[0]!.starts_at).toISOString()).toBe(next);
    const evRem = await eventReminders(ev!.id);
    expect(evRem.every((r) => new Date(r.fire_at).getTime() < Date.parse(next))).toBe(true);
    expect(evRem.some((r) => new Date(r.fire_at).getTime() > Date.parse(startsAt))).toBe(true);
    const lead = await leadOf(id);
    expect(new Date(lead.consultation_at!).toISOString()).toBe(next);
    expect(
      (await pendingClientReminders(id)).map((r) => new Date(r.fire_at).toISOString()),
    ).toEqual(clientReminderTimes(new Date(next)).map((t) => t.fireAt.toISOString()));
    expect((await bell(c.id)).map((n) => n.type)).toContain('consultation.rescheduled');
  });

  it('advocate proposes → client rejects: the booked time stays; proposer pushed', async () => {
    const { a, c, id, startsAt } = await booked();
    await a.api.post(`/v1/consultations/${id}/reschedule`, {
      startsAt: inDays(5),
      durationMin: 60,
      mode: 'in_person',
      place: 'Chamber',
    });
    expect((await bell(c.id)).map((n) => n.type)).toContain('consultation.reschedule_proposed');
    const rej = await c.api.post(`/v1/consultations/${id}/reschedule/reject`);
    expect(rej.status).toBe(200);
    expect(rej.body).toMatchObject({ startsAt, durationMin: 30, mode: 'call', reschedule: null });
    expect(new Date((await events(a.id))[0]!.starts_at).toISOString()).toBe(startsAt);
    expect(await pendingClientReminders(id)).toHaveLength(2);
    expect(await bell(a.id)).toContainEqual(
      expect.objectContaining({
        type: 'consultation.reschedule_rejected',
        title: 'The new time was not accepted',
        data: { consultationId: id },
      }),
    );
  });

  it('one open proposal; own proposal cannot be answered; no proposal → 409', async () => {
    const { a, c, id } = await booked();
    conflict(
      await c.api.post(`/v1/consultations/${id}/reschedule/confirm`),
      'CONSULTATION_NO_RESCHEDULE',
    );
    conflict(
      await a.api.post(`/v1/consultations/${id}/reschedule/reject`),
      'CONSULTATION_NO_RESCHEDULE',
    );
    await c.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(3) });
    conflict(
      await a.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(4) }),
      'CONSULTATION_RESCHEDULE_PENDING',
    );
    conflict(
      await c.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(4) }),
      'CONSULTATION_RESCHEDULE_PENDING',
    );
    conflict(
      await c.api.post(`/v1/consultations/${id}/reschedule/confirm`),
      'CONSULTATION_RESCHEDULE_OWN',
    );
    conflict(
      await c.api.post(`/v1/consultations/${id}/reschedule/reject`),
      'CONSULTATION_RESCHEDULE_OWN',
    );
    // after a reject a new proposal is fine
    await a.api.post(`/v1/consultations/${id}/reschedule/reject`);
    expect(
      (await a.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(4) })).status,
    ).toBe(200);
  });

  it('after the start → 409 CONSULTATION_STARTED; a proposed time that passed → 409', async () => {
    const { a, c, id } = await booked();
    await c.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(3) });
    await db
      .updateTable('consultation_requests')
      .set({ reschedule_starts_at: sql<Date>`now() - interval '1 minute'` })
      .where('id', '=', id)
      .execute();
    conflict(
      await a.api.post(`/v1/consultations/${id}/reschedule/confirm`),
      'CONSULTATION_RESCHEDULE_PAST',
    );
    await a.api.post(`/v1/consultations/${id}/reschedule/reject`);
    await startPassed(id);
    conflict(
      await c.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(3) }),
      'CONSULTATION_STARTED',
    );
  });

  it('a consultation accepted with no time can get one through reschedule', async () => {
    const a = await advocate();
    const c = await client();
    const r = await c.api.post('/v1/consultations', {
      advocateId: a.id,
      matterType: 'civil',
      description: 'Need advice on a tenancy notice.',
      preferredMode: 'call',
    });
    await a.api.post(`/v1/consultations/${r.body.id}/accept`, {});
    expect(await events(a.id)).toHaveLength(0);
    await a.api.post(`/v1/consultations/${r.body.id}/reschedule`, { startsAt: inDays(2) });
    const conf = await c.api.post(`/v1/consultations/${r.body.id}/reschedule/confirm`);
    expect(conf.body).toMatchObject({ durationMin: 30, mode: 'call' });
    expect(await events(a.id)).toHaveLength(1);
    expect((await leadOf(r.body.id)).stage).toBe('consultation');
  });
});

// --- cancel ------------------------------------------------------------------------------------
describe('cancel', () => {
  it('client cancels: event + its reminders + client reminders removed; lead open; advocate pushed', async () => {
    const { a, c, id } = await booked();
    const [ev] = await events(a.id);
    const res = await c.api.post(`/v1/consultations/${id}/cancel`, { reason: 'Cannot make it' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'cancelled',
      endedBy: 'client',
      endReason: 'Cannot make it',
    });
    expect(await events(a.id)).toHaveLength(0);
    expect(await eventReminders(ev!.id)).toHaveLength(0);
    expect(await pendingClientReminders(id)).toHaveLength(0);
    const lead = await leadOf(id);
    expect(lead).toMatchObject({
      stage: 'consultation',
      diary_event_id: null,
      consultation_at: null,
    });
    const acts = await db
      .selectFrom('lead_activities')
      .select(['kind', 'text', 'data'])
      .where('lead_id', '=', lead.id)
      .orderBy('at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    expect(acts[0]).toMatchObject({
      kind: 'note',
      text: 'Consultation cancelled by the client',
      data: { by: 'consultation_cancelled' },
    });
    const rows = await bell(a.id);
    expect(rows.at(-1)).toMatchObject({
      type: 'consultation.cancelled',
      title: 'Consultation cancelled',
      data: { consultationId: id },
    });
    expect(JSON.stringify(rows)).not.toContain('Cannot make it');
  });

  it('advocate cancels: client pushed; a pending reschedule is cleared', async () => {
    const { a, c, id } = await booked();
    await c.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(3) });
    const res = await a.api.post(`/v1/consultations/${id}/cancel`);
    expect(res.body).toMatchObject({ status: 'cancelled', endedBy: 'advocate', reschedule: null });
    expect((await bell(c.id)).at(-1)!.type).toBe('consultation.cancelled');
  });

  it('only before the start → 409 CONSULTATION_STARTED after it', async () => {
    const { a, c, id } = await booked();
    await startPassed(id);
    conflict(await c.api.post(`/v1/consultations/${id}/cancel`), 'CONSULTATION_STARTED');
    conflict(await a.api.post(`/v1/consultations/${id}/cancel`), 'CONSULTATION_STARTED');
  });
});

// --- complete / no-show ------------------------------------------------------------------------------
describe('complete / no-show', () => {
  it('only after the start → 409 CONSULTATION_NOT_STARTED before it', async () => {
    const { a, id } = await booked();
    conflict(await a.api.post(`/v1/consultations/${id}/complete`), 'CONSULTATION_NOT_STARTED');
    conflict(await a.api.post(`/v1/consultations/${id}/no-show`), 'CONSULTATION_NOT_STARTED');
  });

  it('complete: lead keeps its stage, event kept, client pushed', async () => {
    const { a, c, id } = await booked();
    await startPassed(id);
    const res = await a.api.post(`/v1/consultations/${id}/complete`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'completed', endedBy: 'advocate' });
    expect(res.body.endedAt).not.toBeNull();
    const lead = await leadOf(id);
    expect(lead.stage).toBe('consultation');
    expect(await events(a.id)).toHaveLength(1);
    expect((await bell(c.id)).at(-1)).toMatchObject({
      type: 'consultation.completed',
      data: { consultationId: id },
      deep_link: `advo360://consultations/${id}`,
    });
    // the lead goes on as usual
    expect((await a.api.post(`/v1/leads/${lead.id}/quote`, { amountPaise: 100000 })).status).toBe(
      200,
    );
  });

  it('accepted with no time: complete any time; no-show needs a start', async () => {
    const a = await advocate();
    const c = await client();
    const r = await c.api.post('/v1/consultations', {
      advocateId: a.id,
      matterType: 'civil',
      description: 'Need advice on a tenancy notice.',
      preferredMode: 'call',
    });
    await a.api.post(`/v1/consultations/${r.body.id}/accept`, {});
    conflict(
      await a.api.post(`/v1/consultations/${r.body.id}/no-show`),
      'CONSULTATION_NOT_STARTED',
    );
    expect((await a.api.post(`/v1/consultations/${r.body.id}/complete`)).body.status).toBe(
      'completed',
    );
  });

  it('no-show: lead stays open with a timeline line; client pushed', async () => {
    const { a, c, id } = await booked();
    await startPassed(id);
    const res = await a.api.post(`/v1/consultations/${id}/no-show`);
    expect(res.body).toMatchObject({ status: 'no_show', endedBy: 'advocate' });
    const lead = await leadOf(id);
    expect(lead.stage).toBe('consultation');
    const last = await db
      .selectFrom('lead_activities')
      .select(['kind', 'data'])
      .where('lead_id', '=', lead.id)
      .orderBy('at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(last).toMatchObject({ kind: 'note', data: { by: 'consultation_no_show' } });
    expect((await bell(c.id)).at(-1)!.type).toBe('consultation.no_show');
  });
});

// --- every blocked transition ------------------------------------------------------------------
describe('blocked transitions', () => {
  it('15b actions on pending / proposed / ended requests → 409 CONSULTATION_STATE_CONFLICT', async () => {
    const a = await advocate();
    const c = await client();
    const mk = async () =>
      (
        await c.api.post('/v1/consultations', {
          advocateId: a.id,
          matterType: 'civil',
          description: 'Need advice on a tenancy notice.',
          preferredMode: 'call',
        })
      ).body.id as string;
    const acts = (id: string) => [
      c.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(3) }),
      a.api.post(`/v1/consultations/${id}/reschedule`, { startsAt: inDays(3) }),
      c.api.post(`/v1/consultations/${id}/reschedule/confirm`),
      a.api.post(`/v1/consultations/${id}/reschedule/reject`),
      c.api.post(`/v1/consultations/${id}/cancel`),
      a.api.post(`/v1/consultations/${id}/cancel`),
      a.api.post(`/v1/consultations/${id}/complete`),
      a.api.post(`/v1/consultations/${id}/no-show`),
    ];
    const expectAll = async (id: string, status: string) => {
      for (const res of await Promise.all(acts(id))) {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CONSULTATION_STATE_CONFLICT');
        expect(res.body.error.details.status).toBe(status);
      }
    };
    const p = await mk();
    await expectAll(p, 'pending');
    await a.api.post(`/v1/consultations/${p}/propose`, {
      startsAt: inDays(2),
      durationMin: 30,
      mode: 'call',
    });
    await expectAll(p, 'proposed');
    await c.api.post(`/v1/consultations/${p}/withdraw`);
    await expectAll(p, 'withdrawn');

    // cancelled / completed / no_show are final
    const x = await mk();
    await a.api.post(`/v1/consultations/${x}/accept`, {
      startsAt: inDays(2),
      durationMin: 30,
      mode: 'call',
    });
    await c.api.post(`/v1/consultations/${x}/cancel`);
    await expectAll(x, 'cancelled');
    const y = await mk();
    await a.api.post(`/v1/consultations/${y}/accept`, {});
    await a.api.post(`/v1/consultations/${y}/complete`);
    await expectAll(y, 'completed');
    // 15a actions on a cancelled one too
    for (const res of await Promise.all([
      a.api.post(`/v1/consultations/${x}/accept`),
      c.api.post(`/v1/consultations/${x}/confirm`),
      c.api.post(`/v1/consultations/${x}/withdraw`),
    ])) {
      expect(res.body.error.code).toBe('CONSULTATION_STATE_CONFLICT');
    }
  });

  it('cancelled / completed show in status=ended', async () => {
    const { c, id } = await booked();
    await c.api.post(`/v1/consultations/${id}/cancel`);
    const ended = await c.api.get('/v1/consultations?status=ended');
    expect(ended.body.items.map((i: { id: string }) => i.id)).toEqual([id]);
  });
});

// --- lead route on a client_app lead ----------------------------------------------------------
describe('lead /consultation on a client_app lead', () => {
  it('409 LEAD_HAS_CONSULTATION while the request is live; normal once it ended', async () => {
    const { a, c, id } = await booked();
    const lead = await leadOf(id);
    const body = { startsAt: inDays(6), durationMin: 30, mode: 'call' };
    const res = await a.api.post(`/v1/leads/${lead.id}/consultation`, body);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'LEAD_HAS_CONSULTATION',
      details: { consultationId: id, status: 'accepted' },
    });
    await c.api.post(`/v1/consultations/${id}/cancel`);
    expect((await a.api.post(`/v1/leads/${lead.id}/consultation`, body)).status).toBe(200);
    expect(await events(a.id)).toHaveLength(1);
  });
});

import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { decrypt } from '../../lib/crypto.js';
import { canMove, LEAD_STAGES, type LeadStage } from './lead-stage.js';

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
  patch: (path: string, body: object) => request(app).patch(path).set(bearer(token)).send(body),
  del: (path: string) => request(app).delete(path).set(bearer(token)),
});
type Api = ReturnType<typeof api>;

const paths = (res: request.Response): string[] =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

async function advocate(name = 'Adv Person', verified = true) {
  const p = await person(app, 'advocate', name);
  if (verified) await setAdvocateStatus(p.id, 'verified');
  return { id: p.id, api: api(p.token) };
}

const inDays = (d: number) => new Date(Date.now() + d * 24 * 3600_000).toISOString();

async function newLead(a: Api, body: object = {}) {
  const res = await a.post('/v1/leads', {
    name: 'Ramesh Kulkarni',
    phone: '9876543210',
    source: 'walk_in',
    matterType: 'property',
    enquiry: 'Boundary dispute with neighbour',
    ...body,
  });
  if (res.status !== 201) throw new Error(`lead ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as { id: string; stage: LeadStage; phone: string };
}

async function forceStage(id: string, stage: LeadStage) {
  await db
    .updateTable('leads')
    .set({ stage, closed_reason: stage === 'closed' ? 'lost' : null })
    .where('id', '=', id)
    .execute();
}

const ID = '0193c4a2-1111-7000-8000-000000000001';

// --- auth, role, ownership --------------------------------------------------------------------
describe('access', () => {
  it('401 without a token', async () => {
    expect((await request(app).get('/v1/leads')).status).toBe(401);
    expect((await request(app).post('/v1/leads').send({})).status).toBe(401);
  });

  it('403 for a client', async () => {
    const c = await person(app, 'client');
    const res = await api(c.token).get('/v1/leads');
    expect(res.status).toBe(403);
  });

  it('403 for an unverified advocate', async () => {
    const a = await advocate('Pending', false);
    expect((await a.api.get('/v1/leads')).status).toBe(403);
  });

  it("404 on another advocate's lead, on every route", async () => {
    const a = await advocate('Owner');
    const b = await advocate('Other');
    const lead = await newLead(a.api);
    const id = lead.id;
    const calls = [
      b.api.get(`/v1/leads/${id}`),
      b.api.patch(`/v1/leads/${id}`, { area: 'Kothrud' }),
      b.api.del(`/v1/leads/${id}`),
      b.api.post(`/v1/leads/${id}/restore`),
      b.api.post(`/v1/leads/${id}/stage`, { stage: 'contacted' }),
      b.api.post(`/v1/leads/${id}/activities`, { kind: 'called' }),
      b.api.post(`/v1/leads/${id}/consultation`, {
        startsAt: inDays(2),
        durationMin: 30,
        mode: 'call',
      }),
      b.api.post(`/v1/leads/${id}/quote`, { amountPaise: 100 }),
      b.api.post(`/v1/leads/${id}/convert`, {}),
      b.api.post(`/v1/leads/${id}/reminder`, { at: inDays(1) }),
      b.api.post(`/v1/leads/${id}/refer`, { advocateId: a.id }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect((await b.api.get('/v1/leads')).body.items).toEqual([]);
    expect((await a.api.get(`/v1/leads/${id}`)).body.stage).toBe('new');
  });

  it('404 for an unknown id', async () => {
    const a = await advocate();
    expect((await a.api.get(`/v1/leads/${ID}`)).status).toBe(404);
  });
});

// --- create, read, list -----------------------------------------------------------------------
describe('create and read', () => {
  it('creates a lead with a created activity', async () => {
    const a = await advocate();
    const lead = await newLead(a.api, { email: 'Ramesh@Example.com', area: 'Kothrud' });
    expect(lead).toMatchObject({
      stage: 'new',
      phone: '+919876543210',
      email: 'ramesh@example.com',
      source: 'walk_in',
      nextStep: 'Call back today',
      caseId: null,
    });
    const detail = await a.api.get(`/v1/leads/${lead.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.activities.map((x: { kind: string }) => x.kind)).toEqual(['created']);
  });

  it('validation errors list the fields', async () => {
    const a = await advocate();
    const res = await a.api.post('/v1/leads', { name: '', phone: '123', source: 'client_app' });
    expect(res.status).toBe(400);
    expect(paths(res)).toEqual(expect.arrayContaining(['name', 'phone', 'source']));
    const extra = await a.api.post('/v1/leads', { name: 'X', source: 'other', stage: 'quoted' });
    expect(extra.status).toBe(400);
  });

  it('Idempotency-Key replays the create', async () => {
    const a = await advocate();
    const key = randomUUID();
    const body = { name: 'Same Person', source: 'other' };
    const one = await a.api.post('/v1/leads', body, { 'Idempotency-Key': key });
    const two = await a.api.post('/v1/leads', body, { 'Idempotency-Key': key });
    expect(one.status).toBe(201);
    expect(two.body.id).toBe(one.body.id);
    const n = await db.selectFrom('leads').select(db.fn.countAll().as('n')).executeTakeFirst();
    expect(Number(n?.n)).toBe(1);
  });

  it('lists open leads newest first with a cursor; filters by stage and search', async () => {
    const a = await advocate();
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push((await newLead(a.api, { name: `Lead Number ${i}`, phone: `98765000${i}0` })).id);
    }
    await forceStage(ids[0]!, 'closed');

    const first = await a.api.get('/v1/leads?limit=1');
    expect(first.body.items.map((l: { id: string }) => l.id)).toEqual([ids[2]]);
    const second = await a.api.get(`/v1/leads?limit=1&cursor=${first.body.nextCursor}`);
    expect(second.body.items.map((l: { id: string }) => l.id)).toEqual([ids[1]]);
    expect(second.body.nextCursor).toBeNull();

    const closed = await a.api.get('/v1/leads?stage=closed');
    expect(closed.body.items.map((l: { id: string }) => l.id)).toEqual([ids[0]]);
    const all = await a.api.get('/v1/leads?stage=all');
    expect(all.body.items).toHaveLength(3);

    const byName = await a.api.get('/v1/leads?stage=all&q=number 1');
    expect(byName.body.items.map((l: { id: string }) => l.id)).toEqual([ids[1]]);
    const byPhone = await a.api.get('/v1/leads?stage=all&q=9876500020');
    expect(byPhone.body.items.map((l: { id: string }) => l.id)).toEqual([ids[2]]);
  });

  it('summary counts stages and quoted fees', async () => {
    const a = await advocate();
    const one = await newLead(a.api);
    await newLead(a.api);
    await a.api.post(`/v1/leads/${one.id}/quote`, { amountPaise: 2_500_000 });
    const res = await a.api.get('/v1/leads/summary');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      open: 2,
      retained: 0,
      feesQuotedPaise: 2_500_000,
      byStage: { new: 1, quoted: 1 },
    });
  });

  it('patch updates contact fields', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const res = await a.api.patch(`/v1/leads/${lead.id}`, { area: 'Aundh', phone: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ area: 'Aundh', phone: null });
    expect((await a.api.patch(`/v1/leads/${lead.id}`, {})).status).toBe(400);
  });
});

// --- stage transitions through the routes -----------------------------------------------------
describe('stage transitions', () => {
  /** The route that sets each target stage. */
  const move = (a: Api, id: string, to: LeadStage) => {
    switch (to) {
      case 'contacted':
        return a.post(`/v1/leads/${id}/stage`, { stage: 'contacted' });
      case 'closed':
        return a.post(`/v1/leads/${id}/stage`, { stage: 'closed', reason: 'lost' });
      case 'consultation':
        return a.post(`/v1/leads/${id}/consultation`, {
          startsAt: inDays(3),
          durationMin: 30,
          mode: 'in_person',
        });
      case 'quoted':
        return a.post(`/v1/leads/${id}/quote`, { amountPaise: 1_000_000 });
      case 'retained':
        return a.post(`/v1/leads/${id}/convert`, {});
      default:
        throw new Error(`no route sets ${to}`);
    }
  };
  /** Rebooking a consultation and re-quoting are allowed repeats. */
  const repeatOk = (from: LeadStage, to: LeadStage) =>
    from === to && (to === 'consultation' || to === 'quoted');

  const targets = LEAD_STAGES.filter((s) => s !== 'new');

  it('every allowed and every blocked move (all from × to pairs)', async () => {
    const a = await advocate();
    for (const from of LEAD_STAGES) {
      for (const to of targets) {
        const lead = await newLead(a.api, { name: `${from} to ${to}` });
        await forceStage(lead.id, from);
        const res = await move(a.api, lead.id, to);
        const ok = canMove(from, to) || repeatOk(from, to);
        if (ok) {
          expect([200, 201], `${from} → ${to}`).toContain(res.status);
          const stage = (await a.api.get(`/v1/leads/${lead.id}`)).body.stage;
          expect(stage, `${from} → ${to}`).toBe(to);
        } else {
          expect(res.status, `${from} → ${to}`).toBe(422);
          expect(res.body.error.code).toBe('LEAD_STAGE_INVALID');
          expect(res.body.error.details).toMatchObject({ from, to });
          const stage = (await a.api.get(`/v1/leads/${lead.id}`)).body.stage;
          expect(stage).toBe(from);
        }
      }
    }
  });

  it('/stage accepts only contacted and closed; closed needs a reason', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    for (const stage of ['new', 'consultation', 'quoted', 'retained']) {
      const res = await a.api.post(`/v1/leads/${lead.id}/stage`, { stage });
      expect(res.status).toBe(400);
      expect(paths(res)).toContain('stage');
    }
    const noReason = await a.api.post(`/v1/leads/${lead.id}/stage`, { stage: 'closed' });
    expect(paths(noReason)).toContain('reason');
    const referred = await a.api.post(`/v1/leads/${lead.id}/stage`, {
      stage: 'closed',
      reason: 'referred',
    });
    expect(paths(referred)).toContain('reason');
  });

  it('close then reopen logs activities and clears the reason', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const closed = await a.api.post(`/v1/leads/${lead.id}/stage`, {
      stage: 'closed',
      reason: 'not_a_fit',
    });
    expect(closed.body).toMatchObject({ stage: 'closed', closedReason: 'not_a_fit' });
    const reopened = await a.api.post(`/v1/leads/${lead.id}/stage`, { stage: 'contacted' });
    expect(reopened.body).toMatchObject({ stage: 'contacted', closedReason: null });
    const kinds = (await a.api.get(`/v1/leads/${lead.id}`)).body.activities.map(
      (x: { kind: string }) => x.kind,
    );
    expect(kinds).toEqual(expect.arrayContaining(['closed', 'reopened']));
  });

  it('logging a call on a new lead moves it to contacted', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const res = await a.api.post(`/v1/leads/${lead.id}/activities`, { kind: 'called' });
    expect(res.status).toBe(201);
    expect((await a.api.get(`/v1/leads/${lead.id}`)).body.stage).toBe('contacted');
    const note = await a.api.post(`/v1/leads/${lead.id}/activities`, { kind: 'note' });
    expect(paths(note)).toContain('text');
  });
});

// --- consultation, follow-up, diary -----------------------------------------------------------
describe('diary events', () => {
  it('a consultation is a diary appointment linked to the lead', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const startsAt = inDays(2);
    const res = await a.api.post(`/v1/leads/${lead.id}/consultation`, {
      startsAt,
      durationMin: 45,
      mode: 'video',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ stage: 'consultation', consultationMode: 'video' });
    const row = await db
      .selectFrom('leads')
      .select('diary_event_id')
      .where('id', '=', lead.id)
      .executeTakeFirstOrThrow();
    const ev = await a.api.get(`/v1/diary/events/${row.diary_event_id}`);
    expect(ev.status).toBe(200);
    expect(ev.body).toMatchObject({ kind: 'appointment', leadId: lead.id });
    expect(ev.body.title).toBe('Consultation: Ramesh Kulkarni');
  });

  it('a follow-up reminder is a diary reminder with a lead.follow_up push', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const at = inDays(1);
    const res = await a.api.post(`/v1/leads/${lead.id}/reminder`, { at });
    expect(res.status).toBe(200);
    expect(res.body.followUpAt).toBe(new Date(at).toISOString());
    const reminders = await db
      .selectFrom('reminders')
      .select(['type', 'status', 'data'])
      .where('user_id', '=', a.id)
      .execute();
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({ type: 'lead.follow_up', status: 'pending' });
    expect((reminders[0]!.data as { leadId: string }).leadId).toBe(lead.id);

    // moving the event in the Diary moves the follow-up
    const row = await db
      .selectFrom('leads')
      .select('follow_up_event_id')
      .where('id', '=', lead.id)
      .executeTakeFirstOrThrow();
    const later = inDays(2);
    const moved = await a.api.patch(`/v1/diary/events/${row.follow_up_event_id}`, {
      startsAt: later,
    });
    expect(moved.status).toBe(200);
    expect((await a.api.get(`/v1/leads/${lead.id}`)).body.followUpAt).toBe(
      new Date(later).toISOString(),
    );
    // deleting it in the Diary clears it
    await a.api.del(`/v1/diary/events/${row.follow_up_event_id}`);
    expect((await a.api.get(`/v1/leads/${lead.id}`)).body.followUpAt).toBeNull();

    // clearing through the lead route
    await a.api.post(`/v1/leads/${lead.id}/reminder`, { at: inDays(1) });
    const cleared = await a.api.post(`/v1/leads/${lead.id}/reminder`, { at: null });
    expect(cleared.body.followUpAt).toBeNull();
  });

  it('a follow-up is refused on a closed lead and in the past', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const past = await a.api.post(`/v1/leads/${lead.id}/reminder`, { at: inDays(-1) });
    expect(paths(past)).toContain('at');
    await forceStage(lead.id, 'closed');
    const res = await a.api.post(`/v1/leads/${lead.id}/reminder`, { at: inDays(1) });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('LEAD_STAGE_INVALID');
  });
});

// --- convert ----------------------------------------------------------------------------------
describe('convert', () => {
  it('creates the case, maps the fields, retains the lead and audits', async () => {
    const a = await advocate();
    const courtId = await insertCourt();
    const lead = await newLead(a.api);
    await a.api.post(`/v1/leads/${lead.id}/reminder`, { at: inDays(1) });
    const res = await a.api.post(`/v1/leads/${lead.id}/convert`, { courtId });
    expect(res.status).toBe(201);
    const caseId = res.body.caseId as string;
    expect(res.body.lead).toMatchObject({ stage: 'retained', caseId, followUpAt: null });

    const c = await db
      .selectFrom('cases')
      .selectAll()
      .where('id', '=', caseId)
      .executeTakeFirstOrThrow();
    expect(c).toMatchObject({
      advocate_id: a.id,
      title: 'Ramesh Kulkarni',
      case_type: 'property',
      court_id: courtId,
      client_name: 'Ramesh Kulkarni',
      client_phone: '+919876543210',
      client_user_id: null,
    });
    const notes = await db
      .selectFrom('case_notes')
      .select(['body', 'internal'])
      .where('case_id', '=', caseId)
      .execute();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.internal).toBe(true);
    expect(decrypt(notes[0]!.body)).toContain('Boundary dispute with neighbour');

    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_id'])
      .where('target_id', '=', lead.id)
      .execute();
    expect(audit).toEqual([{ action: 'lead.convert', actor_id: a.id }]);

    const caseRes = await a.api.get(`/v1/cases/${caseId}`);
    expect(caseRes.status).toBe(200);

    const again = await a.api.post(`/v1/leads/${lead.id}/convert`, {});
    expect(again.status).toBe(422);
    expect(again.body.error.code).toBe('LEAD_STAGE_INVALID');
  });

  it('title and case type from the body win', async () => {
    const a = await advocate();
    const lead = await newLead(a.api, { matterType: null });
    const res = await a.api.post(`/v1/leads/${lead.id}/convert`, {
      title: 'Kulkarni v. Joshi',
      caseType: 'civil',
    });
    expect(res.status).toBe(201);
    const c = await db
      .selectFrom('cases')
      .select(['title', 'case_type'])
      .where('id', '=', res.body.caseId)
      .executeTakeFirstOrThrow();
    expect(c).toEqual({ title: 'Kulkarni v. Joshi', case_type: 'civil' });
  });

  it('an unknown court is a validation error and nothing changes', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const res = await a.api.post(`/v1/leads/${lead.id}/convert`, { courtId: ID });
    expect(res.status).toBe(400);
    expect((await a.api.get(`/v1/leads/${lead.id}`)).body.stage).toBe('new');
    const n = await db.selectFrom('cases').select(db.fn.countAll().as('n')).executeTakeFirst();
    expect(Number(n?.n)).toBe(0);
  });
});

// --- referral ---------------------------------------------------------------------------------
describe('refer', () => {
  it('copies the lead to a verified advocate, closes the original and notifies', async () => {
    const a = await advocate('Anil Deshmukh');
    const b = await advocate('Bina Rao');
    const lead = await newLead(a.api);
    const res = await a.api.post(`/v1/leads/${lead.id}/refer`, {
      advocateId: b.id,
      note: 'Property matter, your area',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ stage: 'closed', closedReason: 'referred' });

    const theirs = await b.api.get('/v1/leads');
    expect(theirs.body.items).toHaveLength(1);
    const copy = theirs.body.items[0];
    expect(copy).toMatchObject({
      stage: 'new',
      source: 'referral',
      sourceDetail: 'Adv. Anil Deshmukh',
      name: 'Ramesh Kulkarni',
      phone: '+919876543210',
    });
    expect(copy.id).not.toBe(lead.id);

    const bell = await db
      .selectFrom('notifications')
      .select(['type', 'title', 'body'])
      .where('user_id', '=', b.id)
      .execute();
    expect(bell).toHaveLength(1);
    expect(bell[0]!.type).toBe('lead.new');
    // generic text: no lead details on the lock screen
    expect(JSON.stringify(bell[0])).not.toContain('Ramesh');

    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', lead.id)
      .execute();
    expect(audit.map((r) => r.action)).toEqual(['lead.refer']);
  });

  it('a referrer whose stored name already has "Adv." gets the prefix once', async () => {
    const a = await advocate('Adv. Rohit Gokhale');
    const b = await advocate('Bina Rao');
    const lead = await newLead(a.api);
    expect((await a.api.post(`/v1/leads/${lead.id}/refer`, { advocateId: b.id })).status).toBe(200);
    const theirs = await b.api.get('/v1/leads');
    expect(theirs.body.items[0].sourceDetail).toBe('Adv. Rohit Gokhale');
  });

  it('self → 422 LEAD_REFER_SELF', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    const res = await a.api.post(`/v1/leads/${lead.id}/refer`, { advocateId: a.id });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('LEAD_REFER_SELF');
  });

  it('unverified, suspended, deleted, client, blocked or unknown target → 422', async () => {
    const a = await advocate();
    const unverified = await advocate('Unverified', false);
    const suspended = await advocate('Suspended');
    await db
      .updateTable('users')
      .set({ status: 'suspended' })
      .where('id', '=', suspended.id)
      .execute();
    const profileSuspended = await advocate('Profile Suspended');
    await setAdvocateStatus(profileSuspended.id, 'suspended');
    const deleted = await advocate('Deleted');
    await db
      .updateTable('users')
      .set({ deleted_at: sql<Date>`now()` })
      .where('id', '=', deleted.id)
      .execute();
    const blocked = await advocate('Blocked');
    await db.insertInto('blocks').values({ blocker_id: blocked.id, blocked_id: a.id }).execute();
    const client = await person(app, 'client');

    const lead = await newLead(a.api);
    for (const target of [
      unverified.id,
      suspended.id,
      profileSuspended.id,
      deleted.id,
      blocked.id,
      client.id,
      ID,
    ]) {
      const res = await a.api.post(`/v1/leads/${lead.id}/refer`, { advocateId: target });
      expect(res.status, target).toBe(422);
      expect(res.body.error.code).toBe('LEAD_REFER_TARGET_INVALID');
    }
    expect((await a.api.get(`/v1/leads/${lead.id}`)).body.stage).toBe('new');
    expect(await db.selectFrom('leads').select('id').execute()).toHaveLength(1);
  });

  it('a closed or retained lead cannot be referred', async () => {
    const a = await advocate();
    const b = await advocate('Target');
    const lead = await newLead(a.api);
    await forceStage(lead.id, 'retained');
    const res = await a.api.post(`/v1/leads/${lead.id}/refer`, { advocateId: b.id });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('LEAD_STAGE_INVALID');
  });
});

// --- delete, restore --------------------------------------------------------------------------
describe('delete and restore', () => {
  it('soft delete hides the lead and its open diary events; restore within 30 days', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    await a.api.post(`/v1/leads/${lead.id}/reminder`, { at: inDays(1) });
    expect((await a.api.del(`/v1/leads/${lead.id}`)).status).toBe(204);
    expect((await a.api.get(`/v1/leads/${lead.id}`)).status).toBe(404);
    expect((await a.api.get('/v1/leads?stage=all')).body.items).toEqual([]);
    expect(await db.selectFrom('diary_events').select('id').execute()).toEqual([]);
    const pending = await db
      .selectFrom('reminders')
      .select('id')
      .where('status', '=', 'pending')
      .execute();
    expect(pending).toEqual([]);

    await db
      .updateTable('leads')
      .set({ deleted_at: sql<Date>`now() - interval '29 days'` })
      .where('id', '=', lead.id)
      .execute();
    const restored = await a.api.post(`/v1/leads/${lead.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ id: lead.id, followUpAt: null });
    expect((await a.api.get(`/v1/leads/${lead.id}`)).status).toBe(200);
  });

  it('restore after 30 days → 404; restoring a live lead → 404', async () => {
    const a = await advocate();
    const lead = await newLead(a.api);
    expect((await a.api.post(`/v1/leads/${lead.id}/restore`)).status).toBe(404);
    await a.api.del(`/v1/leads/${lead.id}`);
    await db
      .updateTable('leads')
      .set({ deleted_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', lead.id)
      .execute();
    expect((await a.api.post(`/v1/leads/${lead.id}/restore`)).status).toBe(404);
  });
});

// --- recently deleted (?deleted=true) ----------------------------------------------------------
describe('recently deleted', () => {
  const setDeletedAt = (id: string, interval: string) =>
    db
      .updateTable('leads')
      .set({ deleted_at: sql<Date>`now() - ${sql.raw(`interval '${interval}'`)}` })
      .where('id', '=', id)
      .execute();

  it('lists a deleted lead with deletedAt; gone again after restore', async () => {
    const a = await advocate();
    const live = await newLead(a.api, { name: 'Still here' });
    const lead = await newLead(a.api, { name: 'Ganesh Jadhav' });
    expect((await a.api.get('/v1/leads?deleted=true')).body).toEqual({ items: [], nextCursor: null });
    expect((await a.api.get(`/v1/leads/${live.id}`)).body.deletedAt).toBeNull();

    await a.api.del(`/v1/leads/${lead.id}`);
    const res = await a.api.get('/v1/leads?deleted=true');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ id: lead.id, name: 'Ganesh Jadhav', stage: 'new' });
    expect(Date.parse(res.body.items[0].deletedAt)).not.toBeNaN();
    // The live list is unchanged.
    expect((await a.api.get('/v1/leads')).body.items.map((l: { id: string }) => l.id)).toEqual([
      live.id,
    ]);

    const restored = await a.api.post(`/v1/leads/${lead.id}/restore`);
    expect(restored.body.deletedAt).toBeNull();
    expect((await a.api.get('/v1/leads?deleted=true')).body.items).toEqual([]);
  });

  it('includes every stage by default; a stage filter still works', async () => {
    const a = await advocate();
    const closed = await newLead(a.api);
    await forceStage(closed.id, 'closed');
    const fresh = await newLead(a.api);
    await a.api.del(`/v1/leads/${closed.id}`);
    await a.api.del(`/v1/leads/${fresh.id}`);
    expect((await a.api.get('/v1/leads?deleted=true')).body.items).toHaveLength(2);
    const onlyClosed = await a.api.get('/v1/leads?deleted=true&stage=closed');
    expect(onlyClosed.body.items.map((l: { id: string }) => l.id)).toEqual([closed.id]);
  });

  it("another advocate's deleted leads are never listed", async () => {
    const a = await advocate();
    const b = await advocate();
    const lead = await newLead(a.api);
    await a.api.del(`/v1/leads/${lead.id}`);
    expect((await b.api.get('/v1/leads?deleted=true')).body.items).toEqual([]);
  });

  it('not listed after 30 days', async () => {
    const a = await advocate();
    const recent = await newLead(a.api, { name: 'Recent' });
    const old = await newLead(a.api, { name: 'Old' });
    await a.api.del(`/v1/leads/${recent.id}`);
    await a.api.del(`/v1/leads/${old.id}`);
    await setDeletedAt(recent.id, '29 days');
    await setDeletedAt(old.id, '31 days');
    const res = await a.api.get('/v1/leads?deleted=true');
    expect(res.body.items.map((l: { id: string }) => l.id)).toEqual([recent.id]);
  });

  it('newest delete first, paged with nextCursor', async () => {
    const a = await advocate();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const lead = await newLead(a.api, { name: `Lead ${i}` });
      await a.api.del(`/v1/leads/${lead.id}`);
      await setDeletedAt(lead.id, `${10 - i} hours`); // Lead 2 deleted most recently
      ids.push(lead.id);
    }
    const first = await a.api.get('/v1/leads?deleted=true&limit=2');
    expect(first.body.items.map((l: { id: string }) => l.id)).toEqual([ids[2], ids[1]]);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await a.api.get(
      `/v1/leads?deleted=true&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    );
    expect(second.body.items.map((l: { id: string }) => l.id)).toEqual([ids[0]]);
    expect(second.body.nextCursor).toBeNull();
  });

  it('bad deleted value → 400; client → 403; no token → 401', async () => {
    const a = await advocate();
    const bad = await a.api.get('/v1/leads?deleted=yes');
    expect(bad.status).toBe(400);
    expect(paths(bad)).toContain('deleted');
    const c = await person(app, 'client');
    expect((await api(c.token).get('/v1/leads?deleted=true')).status).toBe(403);
    expect((await request(app).get('/v1/leads?deleted=true')).status).toBe(401);
  });
});

// --- counts.newLeads --------------------------------------------------------------------------
describe('counts.newLeads', () => {
  it('counts live leads in stage new', async () => {
    const a = await advocate();
    const count = async () => (await a.api.get('/v1/me')).body.counts.newLeads as number;
    expect(await count()).toBe(0);
    const one = await newLead(a.api);
    const two = await newLead(a.api);
    expect(await count()).toBe(2);
    await a.api.post(`/v1/leads/${one.id}/stage`, { stage: 'contacted' });
    expect(await count()).toBe(1);
    await a.api.del(`/v1/leads/${two.id}`);
    expect(await count()).toBe(0);
  });
});

// --- purge.leads ------------------------------------------------------------------------------
describe('purge.leads', () => {
  const job = PERIODIC_JOBS.find((j) => j.name === 'purge.leads')!;

  async function seed() {
    const a = await advocate();
    const keepOpen = await newLead(a.api, { name: 'Open lead' });
    const keepRecentClosed = await newLead(a.api, { name: 'Recently closed' });
    const oldClosed = await newLead(a.api, { name: 'Old closed' });
    const oldDeleted = await newLead(a.api, { name: 'Old deleted' });
    const recentDeleted = await newLead(a.api, { name: 'Recent deleted' });
    const retained = await newLead(a.api, { name: 'Retained' });
    await a.api.post(`/v1/leads/${retained.id}/convert`, {});
    await db
      .updateTable('leads')
      .set({ stage: 'closed', closed_reason: 'lost', stage_changed_at: sql<Date>`now()` })
      .where('id', '=', keepRecentClosed.id)
      .execute();
    await db
      .updateTable('leads')
      .set({
        stage: 'closed',
        closed_reason: 'lost',
        stage_changed_at: sql<Date>`now() - interval '25 months'`,
      })
      .where('id', '=', oldClosed.id)
      .execute();
    await db
      .updateTable('leads')
      .set({ deleted_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', oldDeleted.id)
      .execute();
    await db
      .updateTable('leads')
      .set({ deleted_at: sql<Date>`now() - interval '2 days'` })
      .where('id', '=', recentDeleted.id)
      .execute();
    // a retained lead stays while its case exists, however old
    await db
      .updateTable('leads')
      .set({ stage_changed_at: sql<Date>`now() - interval '30 months'` })
      .where('id', '=', retained.id)
      .execute();
    return { keep: [keepOpen.id, keepRecentClosed.id, recentDeleted.id, retained.id] };
  }

  it('is destructive and report mode deletes nothing', async () => {
    expect(job.destructive).toBe(true);
    await seed();
    expect(await job.run('report')).toEqual({ wouldDelete: { deleted: 1, closed: 1 } });
    expect(await db.selectFrom('leads').select('id').execute()).toHaveLength(6);
  });

  it('delete mode removes only expired leads', async () => {
    const { keep } = await seed();
    expect(await job.run('delete')).toEqual({ deleted: { deleted: 1, closed: 1 } });
    const left = (await db.selectFrom('leads').select('id').execute()).map((r) => r.id);
    expect(left.sort()).toEqual([...keep].sort());
  });
});

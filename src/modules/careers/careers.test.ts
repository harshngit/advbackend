import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin, type TestAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { addCalendarDays, todayIst } from '../../lib/istDate.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { CAREERS } from './careers.config.js';

/** Module 19a: listings and their review. */
const app = createApp();
const ID = '0193c4a2-1111-7000-8000-000000000001';

beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => setPushProviderForTests(null));
beforeEach(async () => {
  await resetState();
});

// --- helpers ------------------------------------------------------------------------------------
const as = (p: Person) => call(app, p.token);
const asAdmin = (a: TestAdmin) => call(app, a.accessToken);
const advocate = (name: string) => responder(app, null, { name, available: false });
const student = (name = 'Law Student') => person(app, 'advocate', name);
const inDays = (d: number) => addCalendarDays(todayIst(), d);

const listing = (extra: object = {}) => ({
  title: 'Junior associate, civil side',
  orgName: 'Deshpande & Co',
  kind: 'associate',
  description: 'Drafting, filing and appearing for dates in the civil courts.',
  practiceAreas: ['civil'],
  payText: '₹15,000 a month',
  city: 'Pune',
  workMode: 'on_site',
  ...extra,
});
async function post(p: Person, extra: object = {}): Promise<string> {
  const r = await as(p).post('/v1/jobs', listing(extra));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
const approve = async (m: TestAdmin, id: string) => {
  const r = await asAdmin(m).post(`/v1/admin/careers/jobs/${id}/approve`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const ids = async (p: Person, query = '') =>
  ((await as(p).get(`/v1/jobs${query}`)).body.items as { id: string }[]).map((j) => j.id);
const statusOf = (p: Person, id: string) =>
  as(p)
    .get(`/v1/jobs/${id}`)
    .then((r) => r.status);
const row = (id: string) =>
  db.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const events = async (p: Person) =>
  (
    await db
      .selectFrom('notifications as n')
      .leftJoin('notification_deliveries as d', 'd.notification_id', 'n.id')
      .select(['n.type', 'n.data', 'n.deep_link', 'd.title', 'd.body'])
      .where('n.user_id', '=', p.id)
      .orderBy('n.created_at')
      .execute()
  ).filter((n) => n.type.startsWith('job.'));

// --- access ----------------------------------------------------------------------------------------
describe('access', () => {
  it('401 everywhere without a token; 403 for clients everywhere', async () => {
    const c = await person(app, 'client');
    for (const [method, path] of [
      ['get', '/v1/jobs'],
      ['post', '/v1/jobs'],
      ['get', '/v1/jobs/mine'],
      ['get', `/v1/jobs/${ID}`],
      ['patch', `/v1/jobs/${ID}`],
      ['delete', `/v1/jobs/${ID}`],
      ['post', `/v1/jobs/${ID}/close`],
      ['post', `/v1/jobs/${ID}/reopen`],
      ['post', `/v1/jobs/${ID}/report`],
    ] as const) {
      expect((await request(app)[method](path).send({})).status, path).toBe(401);
      const r = await request(app)
        [method](path)
        .set({ authorization: `Bearer ${c.token}` })
        .send({});
      expect(r.status, path).toBe(403);
    }
  });

  it('an unverified advocate browses but cannot post, edit or reopen', async () => {
    const [a, s, mod] = [
      await advocate('A'),
      await student(),
      await signedInAdmin(app, ['moderator']),
    ];
    const id = await post(a);
    await approve(mod, id);
    expect(await ids(s)).toEqual([id]);
    expect(await statusOf(s, id)).toBe(200);
    for (const r of [
      await as(s).post('/v1/jobs', listing()),
      await as(s).patch(`/v1/jobs/${id}`, { title: 'Mine now' }),
      await as(s).post(`/v1/jobs/${id}/reopen`, {}),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    }
  });

  it('admin routes: verifier 403, app user 401', async () => {
    const [a, v] = [await advocate('A'), await signedInAdmin(app, ['verifier'])];
    for (const [method, path, body] of [
      ['get', '/v1/admin/careers/jobs', {}],
      ['get', `/v1/admin/careers/jobs/${ID}`, {}],
      ['post', `/v1/admin/careers/jobs/${ID}/approve`, {}],
      ['post', `/v1/admin/careers/jobs/${ID}/reject`, { reason: 'x'.repeat(20) }],
      ['post', `/v1/admin/careers/jobs/${ID}/remove`, { reason: 'x'.repeat(20) }],
    ] as const) {
      expect((await asAdmin(v)[method](path, body)).status, path).toBe(403);
      expect((await as(a)[method](path, body)).status, path).toBe(401);
    }
  });

  it("another advocate's listing: 404 on every change, and on reading it before it is live", async () => {
    const [a, b] = [await advocate('A'), await advocate('B')];
    const id = await post(a);
    expect(await statusOf(a, id)).toBe(200);
    for (const r of [
      await as(b).get(`/v1/jobs/${id}`),
      await as(b).patch(`/v1/jobs/${id}`, { title: 'Mine now' }),
      await as(b).del(`/v1/jobs/${id}`),
      await as(b).post(`/v1/jobs/${id}/close`, { reason: 'filled' }),
      await as(b).post(`/v1/jobs/${id}/reopen`, {}),
      await as(b).post(`/v1/jobs/${id}/report`, { reason: 'spam' }),
    ]) {
      expect(r.status).toBe(404);
    }
    expect(await ids(b)).toEqual([]);
    expect(await ids(a)).toEqual([]); // not even mine until it is live
    expect((await as(a).get('/v1/jobs/mine')).body.items).toHaveLength(1);
    expect((await as(b).get('/v1/jobs/mine')).body.items).toEqual([]);
  });
});

// --- posting + review ---------------------------------------------------------------------------------
describe('post and review', () => {
  it('waits for a moderator, then everyone sees it; the poster is told; all audited', async () => {
    const [a, b, mod] = [
      await advocate('Adv Meera'),
      await advocate('B'),
      await signedInAdmin(app, ['moderator']),
    ];
    const court = await insertCourt({ name: 'Pune District Court', state: 'Maharashtra' });
    const r = await as(a).post('/v1/jobs', listing({ courtId: court, applyBy: inDays(10) }));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      status: 'pending_review',
      isMine: true,
      applyBy: inDays(10),
      publishedAt: null,
      applicantCount: 0,
      rejectReason: null,
      court: { id: court },
      poster: { id: a.id, name: 'Adv Meera', verified: true },
    });
    const id = r.body.id as string;
    const bell = JSON.stringify((await asAdmin(mod).get('/v1/admin/notifications')).body);
    expect(bell).toContain('job.submitted');
    expect(bell).not.toContain('Deshpande');

    const queue = await asAdmin(mod).get('/v1/admin/careers/jobs');
    expect(queue.body.items.map((j: { id: string }) => j.id)).toEqual([id]);
    expect((await asAdmin(mod).get(`/v1/admin/careers/jobs/${id}`)).body).toMatchObject({
      id,
      status: 'pending_review',
      openReports: 0,
    });
    const live = await approve(mod, id);
    expect(live).toMatchObject({ status: 'live', applyBy: inDays(10) });
    expect(await ids(b)).toEqual([id]);
    const seen = (await as(b).get(`/v1/jobs/${id}`)).body;
    expect(seen).toMatchObject({
      status: 'live',
      isMine: false,
      applicantCount: null,
      rejectReason: null,
      myApplicationStatus: null,
    });
    expect(JSON.stringify(seen)).not.toContain(a.phone);

    expect(await events(a)).toEqual([
      {
        type: 'job.approved',
        data: { jobId: id },
        deep_link: `advo360://jobs/${id}`,
        title: 'Your job listing is live',
        body: null,
      },
    ]);
    const actions = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_id'])
      .where('target_id', '=', id)
      .orderBy('created_at')
      .execute();
    expect(actions).toEqual([
      { action: 'job.view', actor_id: mod.id },
      { action: 'job.approve', actor_id: mod.id },
    ]);
    const again = await asAdmin(mod).post(`/v1/admin/careers/jobs/${id}/approve`);
    expect([again.status, again.body.error.code]).toEqual([409, 'JOB_STATE_CONFLICT']);
  });

  it('no last date: closes 30 days after going live', async () => {
    const [a, mod] = [await advocate('A'), await signedInAdmin(app, ['super'])];
    const id = await post(a);
    expect((await approve(mod, id)).applyBy).toBe(inDays(CAREERS.defaultOpenDays));
  });

  it('rejected: the poster sees the reason in the app only, edits, and it is reviewed again', async () => {
    const [a, b, mod] = [
      await advocate('A'),
      await advocate('B'),
      await signedInAdmin(app, ['moderator']),
    ];
    const id = await post(a);
    const reason = 'Please remove the phone number from the text.';
    expect(
      (await asAdmin(mod).post(`/v1/admin/careers/jobs/${id}/reject`, { reason: 'short' })).status,
    ).toBe(400);
    const r = await asAdmin(mod).post(`/v1/admin/careers/jobs/${id}/reject`, { reason });
    expect(r.body).toMatchObject({ status: 'rejected', rejectReason: reason });
    expect((await as(a).get(`/v1/jobs/${id}`)).body.rejectReason).toBe(reason);
    expect(await statusOf(b, id)).toBe(404);
    expect(JSON.stringify(await events(a))).not.toContain('phone number');
    const fixed = await as(a).patch(`/v1/jobs/${id}`, {
      description: 'Drafting and filing work, five days a week.',
    });
    expect(fixed.body).toMatchObject({ status: 'pending_review', rejectReason: null });
    await approve(mod, id);
    expect(await ids(b)).toEqual([id]);
  });

  it('editing a live listing hides it until approved; only the last date does not', async () => {
    const [a, b, mod] = [
      await advocate('A'),
      await advocate('B'),
      await signedInAdmin(app, ['moderator']),
    ];
    const id = await post(a);
    await approve(mod, id);
    expect((await as(a).patch(`/v1/jobs/${id}`, { applyBy: inDays(20) })).body).toMatchObject({
      status: 'live',
      applyBy: inDays(20),
    });
    // nothing really changed
    expect((await as(a).patch(`/v1/jobs/${id}`, { city: 'Pune' })).body.status).toBe('live');
    expect((await as(a).patch(`/v1/jobs/${id}`, { city: 'Nashik' })).body.status).toBe(
      'pending_review',
    );
    expect(await statusOf(b, id)).toBe(404);
  });

  it('400 for bad fields, 422 for an unknown court', async () => {
    const a = await advocate('A');
    for (const extra of [
      { title: 'ab' },
      { title: 'x'.repeat(121) },
      { orgName: '' },
      { kind: 'part_time' },
      { description: 'Too short' },
      { practiceAreas: ['cooking'] },
      { workMode: 'moon' },
      { applyBy: inDays(-1) },
      { applyBy: inDays(CAREERS.maxApplyByDays + 1) },
      { status: 'live' },
      { postedBy: ID },
    ]) {
      const r = await as(a).post('/v1/jobs', listing(extra));
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    expect((await as(a).patch(`/v1/jobs/${ID}`, {})).status).toBe(400);
    const r = await as(a).post('/v1/jobs', listing({ courtId: ID }));
    expect([r.status, r.body.error.code]).toEqual([422, 'COURT_NOT_FOUND']);
  });

  it('Idempotency-Key: one listing', async () => {
    const a = await advocate('A');
    const go = () =>
      request(app)
        .post('/v1/jobs')
        .set({ authorization: `Bearer ${a.token}`, 'idempotency-key': ID })
        .send(listing());
    const [x, y] = [await go(), await go()];
    expect(y.body.id).toBe(x.body.id);
  });

  it('5 new a day, 10 open or in review', async () => {
    const a = await advocate('A');
    for (let i = 0; i < CAREERS.newListingsPerDay; i += 1) await post(a);
    const r = await as(a).post('/v1/jobs', listing());
    expect([r.status, r.body.error.code]).toEqual([429, 'JOB_LIMIT_REACHED']);
    const older = () =>
      db
        .updateTable('jobs')
        .set({ created_at: sql<Date>`now() - interval '2 days'` })
        .execute();
    await older();
    for (let i = 0; i < CAREERS.newListingsPerDay; i += 1) await post(a);
    await older();
    const full = await as(a).post('/v1/jobs', listing());
    expect([full.status, full.body.error.details.limit]).toEqual([429, CAREERS.maxOpenListings]);
  });
});

// --- list --------------------------------------------------------------------------------------------
describe('search', () => {
  it('filters, text search, paging; latest approval first', async () => {
    const [a, b, mod] = [
      await advocate('A'),
      await advocate('B'),
      await signedInAdmin(app, ['moderator']),
    ];
    const court = await insertCourt({ name: 'Nashik Court', state: 'Maharashtra' });
    const one = await post(a, {
      title: 'Summer intern',
      kind: 'internship',
      city: 'Nashik',
      courtId: court,
    });
    const two = await post(a, { title: 'Family court junior', practiceAreas: ['family', 'civil'] });
    const three = await post(a, { title: 'Remote drafting 100%', workMode: 'remote', city: null });
    for (const id of [one, two, three]) await approve(mod, id);
    expect(await ids(b)).toEqual([three, two, one]);
    expect(await ids(b, '?kind=internship')).toEqual([one]);
    expect(await ids(b, '?practiceArea=family,criminal')).toEqual([two]);
    expect(await ids(b, '?workMode=remote')).toEqual([three]);
    expect(await ids(b, '?city=nash')).toEqual([one]);
    expect(await ids(b, `?courtId=${court}`)).toEqual([one]);
    expect(await ids(b, '?q=JUNIOR')).toEqual([two]);
    expect(await ids(b, '?q=deshpande')).toHaveLength(3);
    expect(await ids(b, `?q=${encodeURIComponent('0%')}`)).toEqual([three]); // % is not a wildcard
    const p1 = (await as(b).get('/v1/jobs?limit=2')).body;
    const p2 = (await as(b).get(`/v1/jobs?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`))
      .body;
    expect([...p1.items, ...p2.items].map((j: { id: string }) => j.id)).toEqual([three, two, one]);
    expect(p2.nextCursor).toBeNull();
    expect((await as(b).get('/v1/jobs?cursor=nope')).status).toBe(400);
    expect((await as(b).get('/v1/jobs?openToWork=true')).status).toBe(400);
  });

  it('hidden: blocked either way, poster suspended or leaving, last date passed', async () => {
    const [a, b, mod] = [
      await advocate('A'),
      await advocate('B'),
      await signedInAdmin(app, ['moderator']),
    ];
    const id = await post(a, { applyBy: inDays(5) });
    await approve(mod, id);
    const both = async () => [await ids(b), await statusOf(b, id)];
    const open = [[id], 200];
    const hidden = [[], 404];
    expect(await both()).toEqual(open);
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      await db.insertInto('blocks').values({ blocker_id: x.id, blocked_id: y.id }).execute();
      expect(await both()).toEqual(hidden);
      await db.deleteFrom('blocks').execute();
    }
    const profile = (status: string) =>
      db.updateTable('advocate_profiles').set({ status }).where('user_id', '=', a.id).execute();
    await profile('suspended');
    expect(await both()).toEqual(hidden);
    await profile('verified');
    const leaving = (at: Date | null) =>
      db.updateTable('users').set({ deletion_requested_at: at }).where('id', '=', a.id).execute();
    await leaving(new Date());
    expect(await both()).toEqual(hidden);
    await leaving(null);
    expect(await both()).toEqual(open);
    await db
      .updateTable('jobs')
      .set({ apply_by: inDays(-1) })
      .execute();
    expect(await both()).toEqual(hidden);
  });
});

// --- close, expire, delete -------------------------------------------------------------------------------
describe('close, reopen, expire, delete', () => {
  it('closes, reopens through review, and deletes', async () => {
    const [a, b, mod] = [
      await advocate('A'),
      await advocate('B'),
      await signedInAdmin(app, ['moderator']),
    ];
    const id = await post(a);
    expect((await as(a).post(`/v1/jobs/${id}/close`, { reason: 'filled' })).status).toBe(409);
    await approve(mod, id);
    const closed = await as(a).post(`/v1/jobs/${id}/close`, { reason: 'filled' });
    expect(closed.body).toMatchObject({ status: 'closed', closedReason: 'filled' });
    expect(await statusOf(b, id)).toBe(404);
    expect((await as(a).patch(`/v1/jobs/${id}`, { city: 'Nashik' })).status).toBe(409);
    const again = await as(a).post(`/v1/jobs/${id}/reopen`, { applyBy: inDays(7) });
    expect(again.body).toMatchObject({
      status: 'pending_review',
      closedReason: null,
      applyBy: inDays(7),
    });
    expect((await as(a).post(`/v1/jobs/${id}/reopen`, {})).status).toBe(409);
    expect((await as(a).del(`/v1/jobs/${id}`)).status).toBe(204);
    expect(await statusOf(a, id)).toBe(404);
    expect((await asAdmin(mod).get(`/v1/admin/careers/jobs/${id}`)).status).toBe(404);
    expect((await row(id)).deleted_at).not.toBeNull();
  });

  it('jobs.expire closes listings after their last day, not on it', async () => {
    const [a, mod] = [await advocate('A'), await signedInAdmin(app, ['moderator'])];
    const [today, past] = [await post(a, { applyBy: inDays(0) }), await post(a)];
    await approve(mod, today);
    await approve(mod, past);
    await db
      .updateTable('jobs')
      .set({ apply_by: inDays(-1) })
      .where('id', '=', past)
      .execute();
    const job = PERIODIC_JOBS.find((j) => j.name === 'jobs.expire')!;
    expect(await job.run('report')).toEqual({ expired: 1 });
    expect(await row(past)).toMatchObject({ status: 'closed', closed_reason: 'expired' });
    expect((await row(today)).status).toBe('live');
  });

  it('a listing whose last date passed while waiting cannot be approved', async () => {
    const [a, mod] = [await advocate('A'), await signedInAdmin(app, ['moderator'])];
    const id = await post(a, { applyBy: inDays(0) });
    await db
      .updateTable('jobs')
      .set({ apply_by: inDays(-1) })
      .execute();
    expect((await asAdmin(mod).post(`/v1/admin/careers/jobs/${id}/approve`)).status).toBe(409);
  });
});

// --- reports -------------------------------------------------------------------------------------------------
describe('reports', () => {
  it('reported → a moderator removes it: gone, cannot be reopened, reports closed, poster told', async () => {
    const [a, b, s, mod] = [
      await advocate('A'),
      await advocate('B'),
      await student(),
      await signedInAdmin(app, ['moderator']),
    ];
    const id = await post(a);
    await approve(mod, id);
    const own = await as(a).post(`/v1/jobs/${id}/report`, { reason: 'spam' });
    expect([own.status, own.body.error.code]).toEqual([422, 'CANNOT_REPORT_OWN']);
    expect((await as(b).post(`/v1/jobs/${id}/report`, { reason: 'boring' })).status).toBe(400);
    const r = await as(b).post(`/v1/jobs/${id}/report`, { reason: 'fake', note: 'Asks for money' });
    expect(r.status).toBe(201);
    expect((await as(b).post(`/v1/jobs/${id}/report`, { reason: 'fake' })).status).toBe(200);
    await as(s).post(`/v1/jobs/${id}/report`, { reason: 'spam' });
    const list = await asAdmin(mod).get('/v1/admin/reports?targetType=job');
    expect(list.body.items).toHaveLength(2);
    expect((await asAdmin(mod).get(`/v1/admin/careers/jobs/${id}`)).body.openReports).toBe(2);
    const view = await asAdmin(mod).get(`/v1/admin/reports/${r.body.reportId}`);
    expect(view.body).toMatchObject({
      targetType: 'job',
      message: null,
      job: { id, status: 'live' },
    });

    const reason = 'This listing asks applicants for money.';
    const gone = await asAdmin(mod).post(`/v1/admin/careers/jobs/${id}/remove`, { reason });
    expect(gone.body).toMatchObject({ status: 'closed', closedReason: 'removed', openReports: 0 });
    expect(await statusOf(b, id)).toBe(404);
    expect((await as(a).get(`/v1/jobs/${id}`)).body.rejectReason).toBe(reason);
    expect((await as(a).post(`/v1/jobs/${id}/reopen`, {})).status).toBe(409);
    expect(
      (await asAdmin(mod).post(`/v1/admin/careers/jobs/${id}/remove`, { reason })).status,
    ).toBe(409);
    expect((await events(a)).map((e) => e.type)).toEqual(['job.approved', 'job.removed']);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', id)
      .where('action', '=', 'job.remove')
      .execute();
    expect(audit).toHaveLength(1);
  });

  it('the same through the report queue; dismiss leaves the listing alone', async () => {
    const [a, b, s, mod] = [
      await advocate('A'),
      await advocate('B'),
      await student(),
      await signedInAdmin(app, ['moderator']),
    ];
    const id = await post(a);
    await approve(mod, id);
    const report = async (p: Person) =>
      (await as(p).post(`/v1/jobs/${id}/report`, { reason: 'spam' })).body.reportId as string;
    const [r1, r2] = [await report(b), await report(s)];
    const resolve = (r: string, action: string) =>
      asAdmin(mod).post(`/v1/admin/reports/${r}/resolve`, { action });
    expect((await resolve(r1, 'dismiss')).body.status).toBe('dismissed');
    expect(await statusOf(b, id)).toBe(200);
    expect((await resolve(r2, 'remove')).body).toMatchObject({
      status: 'actioned',
      job: { status: 'closed' },
    });
    expect(await statusOf(b, id)).toBe(404);
  });
});

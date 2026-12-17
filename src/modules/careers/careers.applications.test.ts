import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin, type TestAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { getBytes, pathOf, putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { purgeAccounts } from '../../jobs/purge-accounts.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { CAREERS } from './careers.config.js';

/** Module 19b: résumés, applications, who sees a CV and for how long. */
const app = createApp();
const ID = '0193c4a2-1111-7000-8000-000000000001';
const PDF = 'application/pdf';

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

async function upload(p: Person, purpose = 'resume') {
  const bytes = Buffer.from(`cv-${Math.random()}`);
  const t = await as(p).post('/v1/files/uploads', {
    purpose,
    mime: PDF,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  await putBytes(app, t.body.uploadUrl, t.body.headers, bytes);
  expect((await as(p).post(`/v1/files/${t.body.fileId}/complete`)).status).toBe(200);
  return { id: t.body.fileId as string, bytes };
}

/** A live listing of a verified poster. */
async function scene() {
  const poster = await advocate('Adv Poster');
  const mod = await signedInAdmin(app, ['moderator']);
  const post = async (title = 'Junior associate') => {
    const r = await as(poster).post('/v1/jobs', {
      title,
      orgName: 'Deshpande & Co',
      kind: 'associate',
      description: 'Drafting, filing and appearing for dates in the civil courts.',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const ok = await asAdmin(mod).post(`/v1/admin/careers/jobs/${r.body.id}/approve`);
    expect(ok.status).toBe(200);
    return r.body.id as string;
  };
  return { poster, mod, post, jobId: await post() };
}
const apply = (p: Person, jobId: string, body: object = {}) =>
  as(p).post(`/v1/jobs/${jobId}/apply`, body);
async function applied(p: Person, jobId: string, body: object) {
  const r = await apply(p, jobId, body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
const saved = async (p: Person, visibility = 'only_me') => {
  const f = await upload(p);
  const r = await as(p).put('/v1/resume', { fileId: f.id, visibility });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { ...f, shareUrl: r.body.resume.shareUrl as string | null };
};
const urlStatus = async (p: Person, fileId: string) =>
  (await as(p).get(`/v1/files/${fileId}/url`)).status;
const released = async (fileId: string) =>
  (
    await db
      .selectFrom('files')
      .select('deleted_at')
      .where('id', '=', fileId)
      .executeTakeFirstOrThrow()
  ).deleted_at !== null;
const setStatus = (p: Person, id: string, status: string) =>
  as(p).post(`/v1/jobs/applications/${id}/status`, { status });
const application = (id: string) =>
  db.selectFrom('job_applications').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const pushes = async (p: Person, type: string) =>
  db
    .selectFrom('notifications as n')
    .leftJoin('notification_deliveries as d', 'd.notification_id', 'n.id')
    .select(['n.data', 'n.deep_link', 'd.title', 'd.body'])
    .where('n.user_id', '=', p.id)
    .where('n.type', '=', type)
    .execute();

// --- access -----------------------------------------------------------------------------------------
describe('access', () => {
  it('401 without a token, 403 for clients', async () => {
    const c = await person(app, 'client');
    for (const [method, path] of [
      ['get', '/v1/jobs/applications/mine'],
      ['post', `/v1/jobs/${ID}/apply`],
      ['get', `/v1/jobs/${ID}/applications`],
      ['post', `/v1/jobs/applications/${ID}/withdraw`],
      ['post', `/v1/jobs/applications/${ID}/status`],
      ['post', `/v1/jobs/applications/${ID}/chat`],
      ['get', '/v1/resume'],
      ['put', '/v1/resume'],
      ['delete', '/v1/resume'],
      ['post', '/v1/resume/link'],
      ['get', `/v1/advocates/${ID}/resume`],
    ] as const) {
      expect((await request(app)[method](path).send({})).status, path).toBe(401);
      const r = await request(app)
        [method](path)
        .set({ authorization: `Bearer ${c.token}` })
        .send({});
      expect(r.status, path).toBe(403);
    }
  });
});

// --- apply -----------------------------------------------------------------------------------------
describe('apply', () => {
  it('a student applies with an upload, an advocate with the saved résumé; only the poster sees them', async () => {
    const { poster, mod, jobId } = await scene();
    const [s, b] = [await student(), await advocate('Adv B')];
    const cv = await upload(s);
    const a1 = await applied(s, jobId, { resumeFileId: cv.id, note: 'I can start in June.' });
    const mine = await saved(b);
    const none = await apply(await advocate('No CV'), jobId);
    expect([none.status, none.body.error.code]).toEqual([422, 'RESUME_REQUIRED']);
    const a2 = await applied(b, jobId, {});

    const list = (await as(poster).get(`/v1/jobs/${jobId}/applications`)).body;
    expect(list.items).toHaveLength(2);
    expect(list.items[1]).toMatchObject({
      id: a1,
      status: 'submitted',
      note: 'I can start in June.',
      resume: { id: cv.id, mime: PDF, sizeBytes: cv.bytes.length },
      applicant: { id: s.id, name: 'Law Student', verified: false },
    });
    expect(list.items[0]).toMatchObject({
      id: a2,
      resume: { id: mine.id },
      applicant: { id: b.id, verified: true, yearsAtBar: expect.any(Number) },
    });
    for (const secret of [s.phone, b.phone, 'email', 'enrolment']) {
      expect(JSON.stringify(list)).not.toContain(secret);
    }
    const link = await as(poster).get(`/v1/files/${cv.id}/url`);
    expect((await getBytes(app, link.body.url)).body.equals(cv.bytes)).toBe(true);
    expect(await urlStatus(poster, mine.id)).toBe(200);

    // other advocates, and the applicants between them: nothing
    for (const r of [
      await as(b).get(`/v1/jobs/${jobId}/applications`),
      await setStatus(b, a1, 'shortlisted'),
      await as(b).post(`/v1/jobs/applications/${a1}/withdraw`),
      await as(b).post(`/v1/jobs/applications/${a1}/chat`),
      await setStatus(s, a1, 'hired'),
    ]) {
      expect(r.status).toBe(404);
    }
    expect(await urlStatus(b, cv.id)).toBe(404);
    expect(await urlStatus(s, mine.id)).toBe(404);

    // a moderator has no way to them: not in the listing, not by the app routes
    const view = await asAdmin(mod).get(`/v1/admin/careers/jobs/${jobId}`);
    for (const x of [cv.id, mine.id, 'June', 'applicant', 'Law Student']) {
      expect(JSON.stringify(view.body)).not.toContain(x);
    }
    expect((await asAdmin(mod).get(`/v1/files/${cv.id}/url`)).status).toBe(401);
    expect((await asAdmin(mod).get(`/v1/jobs/${jobId}/applications`)).status).toBe(401);

    expect((await as(poster).get(`/v1/jobs/${jobId}`)).body.applicantCount).toBe(2);
    expect((await as(s).get(`/v1/jobs/${jobId}`)).body).toMatchObject({
      myApplicationStatus: 'submitted',
      applicantCount: null,
    });
    const my = (await as(s).get('/v1/jobs/applications/mine')).body.items;
    expect(my).toHaveLength(1);
    expect(my[0]).toMatchObject({ id: a1, job: { id: jobId }, resume: { id: cv.id } });

    // one push per listing and hour, without names
    const got = await pushes(poster, 'job.application_received');
    expect(got).toEqual([
      {
        data: { jobId },
        deep_link: `advo360://jobs/${jobId}/applications`,
        title: 'You have new applications',
        body: null,
      },
    ]);
  });

  it('refused: own listing, twice, someone else’s file, wrong purpose, closed, suspended', async () => {
    const { poster, jobId } = await scene();
    const b = await advocate('Adv B');
    const cv = await upload(b);
    const code = async (p: Person, id: string, body: object = { resumeFileId: cv.id }) => {
      const r = await apply(p, id, body);
      return [r.status, r.body.error?.code];
    };
    expect(await code(poster, jobId)).toEqual([422, 'CANNOT_APPLY_TO_OWN_JOB']);
    expect(await code(await advocate('C'), jobId)).toEqual([404, 'NOT_FOUND']); // b's file
    const photo = await upload(b, 'document');
    expect(await code(b, jobId, { resumeFileId: photo.id })).toEqual([400, 'VALIDATION_FAILED']);
    expect(await code(b, ID)).toEqual([404, 'NOT_FOUND']);
    expect(await code(b, jobId, { resumeFileId: cv.id, note: 'x'.repeat(1001) })).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    const suspended = await responder(app, null, { status: 'suspended', available: false });
    expect(await code(suspended, jobId)).toEqual([403, 'ADVOCATE_SUSPENDED']);
    expect(await code(b, jobId)).toEqual([201, undefined]);
    expect(await code(b, jobId)).toEqual([409, 'ALREADY_APPLIED']);
    await as(poster).post(`/v1/jobs/${jobId}/close`, { reason: 'filled' });
    expect(await code(b, jobId)).toEqual([409, 'JOB_CLOSED']);
    const late = await advocate('Late');
    expect(await code(late, jobId, { resumeFileId: (await upload(late)).id })).toEqual([
      404,
      'NOT_FOUND',
    ]);
    // still in "my applications", and the poster can still open the CV
    expect((await as(b).get('/v1/jobs/applications/mine')).body.items[0].job.status).toBe('closed');
    expect((await as(b).get(`/v1/jobs/${jobId}`)).status).toBe(200);
    expect(await urlStatus(poster, cv.id)).toBe(200);
  });

  it('20 applications a day', async () => {
    const { jobId } = await scene();
    const b = await advocate('B');
    const cv = await upload(b);
    for (let i = 0; i < CAREERS.applicationsPerDay; i += 1) {
      const id = await applied(b, jobId, { resumeFileId: cv.id });
      await db.deleteFrom('job_applications').where('id', '=', id).execute();
    }
    const r = await apply(b, jobId, { resumeFileId: cv.id });
    expect([r.status, r.body.error.code]).toEqual([429, 'APPLICATION_LIMIT_REACHED']);
  });
});

// --- status, withdraw, chat ---------------------------------------------------------------------------
describe('status', () => {
  it('shortlist → hire; reject is final; the push never says which way', async () => {
    const { poster, jobId } = await scene();
    const [s, b] = [await student(), await advocate('B')];
    const a1 = await applied(s, jobId, { resumeFileId: (await upload(s)).id });
    const a2 = await applied(b, jobId, { resumeFileId: (await upload(b)).id });
    expect((await setStatus(poster, a2, 'shortlisted')).body.status).toBe('shortlisted');
    expect((await setStatus(poster, a2, 'shortlisted')).status).toBe(200); // same again: no push
    expect((await setStatus(poster, a1, 'rejected')).body.status).toBe('rejected');
    const no = await setStatus(poster, a1, 'shortlisted');
    expect([no.status, no.body.error.code]).toEqual([409, 'APPLICATION_STATE_CONFLICT']);
    expect((await setStatus(poster, a1, 'submitted')).status).toBe(400);
    expect((await as(s).post(`/v1/jobs/applications/${a1}/withdraw`)).status).toBe(409);
    expect((await setStatus(poster, a2, 'hired')).body.status).toBe('hired');
    const [p] = await pushes(s, 'job.application_updated');
    expect(p).toEqual({
      data: { applicationId: a1, jobId },
      deep_link: `advo360://applications/${a1}`,
      title: 'Your application was updated',
      body: null,
    });
    expect(await pushes(b, 'job.application_updated')).toHaveLength(2);
    const q = (await as(poster).get(`/v1/jobs/${jobId}/applications?status=hired`)).body.items;
    expect(q.map((x: { id: string }) => x.id)).toEqual([a2]);
  });

  it('withdraw: the poster loses the application and the CV at once; the file goes; apply again', async () => {
    const { poster, jobId } = await scene();
    const s = await student();
    const cv = await upload(s);
    const id = await applied(s, jobId, { resumeFileId: cv.id, note: 'Private' });
    const r = await as(s).post(`/v1/jobs/applications/${id}/withdraw`);
    expect(r.body).toMatchObject({ status: 'withdrawn', resume: null, note: null });
    expect(await urlStatus(poster, cv.id)).toBe(404);
    expect(await released(cv.id)).toBe(true);
    expect((await as(poster).get(`/v1/jobs/${jobId}/applications`)).body.items).toEqual([]);
    expect((await as(poster).get(`/v1/jobs/${jobId}`)).body.applicantCount).toBe(0);
    expect((await setStatus(poster, id, 'hired')).status).toBe(404);
    expect((await as(poster).post(`/v1/jobs/applications/${id}/chat`)).status).toBe(404);
    expect((await as(s).post(`/v1/jobs/applications/${id}/withdraw`)).status).toBe(409);
    const again = await applied(s, jobId, { resumeFileId: (await upload(s)).id });
    expect(again).toBe(id);
    expect(await application(id)).toMatchObject({ status: 'submitted', cv_purged_at: null });
  });

  it('withdraw keeps a file that is still my saved résumé or in another application', async () => {
    const { poster, post, jobId } = await scene();
    const other = await post('Second job');
    const b = await advocate('B');
    const mine = await saved(b);
    const a1 = await applied(b, jobId, {});
    const a2 = await applied(b, other, {});
    await as(b).post(`/v1/jobs/applications/${a1}/withdraw`);
    expect(await released(mine.id)).toBe(false);
    expect((await as(b).del('/v1/resume')).status).toBe(204);
    expect(await released(mine.id)).toBe(false); // a2 still uses it
    expect(await urlStatus(poster, mine.id)).toBe(200);
    await as(b).post(`/v1/jobs/applications/${a2}/withdraw`);
    expect(await released(mine.id)).toBe(true);
  });

  it('blocked or suspended applicants disappear for the poster, with their CV', async () => {
    const { poster, jobId } = await scene();
    const b = await advocate('B');
    const cv = await upload(b);
    const id = await applied(b, jobId, { resumeFileId: cv.id });
    const seen = async () => [
      (await as(poster).get(`/v1/jobs/${jobId}/applications`)).body.items.length,
      await urlStatus(poster, cv.id),
      (await as(poster).get(`/v1/jobs/${jobId}`)).body.applicantCount,
    ];
    expect(await seen()).toEqual([1, 200, 1]);
    await db.insertInto('blocks').values({ blocker_id: b.id, blocked_id: poster.id }).execute();
    expect(await seen()).toEqual([0, 404, 0]);
    expect((await setStatus(poster, id, 'hired')).status).toBe(404);
    await db.deleteFrom('blocks').execute();
    const status = (s: string) =>
      db.updateTable('advocate_profiles').set({ status: s }).where('user_id', '=', b.id).execute();
    await status('suspended');
    expect(await seen()).toEqual([0, 404, 0]);
    await status('verified');
    expect(await seen()).toEqual([1, 200, 1]);
  });

  it('the poster opens the chat, the applicant replies; not counted in the daily limit', async () => {
    const { poster, jobId } = await scene();
    const s = await student();
    const id = await applied(s, jobId, { resumeFileId: (await upload(s)).id });
    expect((await as(s).post(`/v1/jobs/applications/${id}/chat`)).status).toBe(403); // unverified
    expect((await as(s).post('/v1/chats', { memberIds: [poster.id] })).status).toBe(403);
    for (let i = 0; i < 10; i += 1) {
      const x = await student(`S${i}`);
      expect((await as(poster).post('/v1/chats', { memberIds: [x.id] })).status).toBe(201);
    }
    const r = await as(poster).post(`/v1/jobs/applications/${id}/chat`);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ kind: 'direct', otherMember: { id: s.id } });
    expect((await as(poster).post(`/v1/jobs/applications/${id}/chat`)).status).toBe(200);
    const text = (p: Person, clientMsgId: string) =>
      as(p).post(`/v1/chats/${r.body.id}/messages`, { kind: 'text', body: 'Hello', clientMsgId });
    expect((await text(poster, '1')).status).toBe(201);
    expect((await text(s, '2')).status).toBe(201);
  });
});

// --- résumé ---------------------------------------------------------------------------------------------
describe('résumé', () => {
  const slugOf = (url: string) => url.split('/r/')[1]!;
  const json = (url: string) => request(app).get(`/v1/public/resume/${slugOf(url)}`);
  const page = (url: string) => request(app).get(pathOf(url));

  it('save, replace, delete; off by default; another file or purpose is refused', async () => {
    const b = await advocate('B');
    expect((await as(b).get('/v1/resume')).body).toEqual({ resume: null });
    expect((await as(b).del('/v1/resume')).status).toBe(404);
    const first = await upload(b);
    const r = await as(b).put('/v1/resume', { fileId: first.id });
    expect(r.body.resume).toMatchObject({
      file: { id: first.id, mime: PDF },
      visibility: 'only_me',
      shareUrl: null,
    });
    const other = await advocate('C');
    expect((await as(other).put('/v1/resume', { fileId: first.id })).status).toBe(404);
    const doc = await upload(b, 'document');
    expect((await as(b).put('/v1/resume', { fileId: doc.id })).status).toBe(400);
    expect((await as(b).put('/v1/resume', { fileId: first.id, visibility: 'all' })).status).toBe(
      400,
    );
    const second = await saved(b);
    expect(await released(first.id)).toBe(true);
    expect((await as(b).del('/v1/resume')).status).toBe(204);
    expect(await released(second.id)).toBe(true);
  });

  it('public link: works without sign-in, no contact details, noindex; revoke and replace kill it', async () => {
    const b = await advocate('Adv Public');
    const cv = await saved(b, 'everyone');
    const url = cv.shareUrl!;
    expect(slugOf(url).length).toBeGreaterThanOrEqual(40);
    const r = await json(url);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      name: 'Adv Public',
      verified: true,
      practiceAreas: ['criminal'],
      file: { mime: PDF },
    });
    expect(Object.keys(r.body).sort()).toEqual([
      'file',
      'name',
      'practiceAreas',
      'verified',
      'yearsAtBar',
    ]);
    const html = await page(url);
    expect(html.status).toBe(200);
    expect(html.text).toContain('Adv Public');
    expect(html.text).toContain('Open résumé');
    for (const res of [r, html]) {
      expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(JSON.stringify([res.body, res.text])).not.toContain(b.phone);
    }
    expect((await getBytes(app, r.body.file.url)).body.equals(cv.bytes)).toBe(true);

    const fresh = (await as(b).post('/v1/resume/link')).body.resume.shareUrl as string;
    expect(fresh).not.toBe(url);
    expect((await json(url)).status).toBe(404);
    expect((await json(fresh)).status).toBe(200);
    const off = await as(b).put('/v1/resume', { fileId: cv.id, visibility: 'only_me' });
    expect(off.body.resume.shareUrl).toBeNull();
    expect((await json(fresh)).status).toBe(404);
    expect((await json(fresh)).headers['x-robots-tag']).toBe('noindex, nofollow');
    const gone = await page(fresh);
    expect([gone.status, gone.text.includes('Not available')]).toEqual([404, true]);
    const link = await as(b).post('/v1/resume/link');
    expect([link.status, link.body.error.code]).toEqual([409, 'RESUME_LINK_OFF']);
    const on = await as(b).put('/v1/resume', { fileId: cv.id, visibility: 'everyone' });
    expect([url, fresh]).not.toContain(on.body.resume.shareUrl);
  });

  it('public link: escaped, gone when suspended or leaving, 30 a minute', async () => {
    const b = await advocate('<b>Bad</b>');
    const url = (await saved(b, 'everyone')).shareUrl!;
    expect((await page(url)).text).not.toContain('<b>Bad</b>');
    const leaving = (at: Date | null) =>
      db.updateTable('users').set({ deletion_requested_at: at }).where('id', '=', b.id).execute();
    await leaving(new Date());
    expect((await json(url)).status).toBe(404);
    await leaving(null);
    let last = 200;
    for (let i = 0; i < CAREERS.publicResumePerMin; i += 1) last = (await json(url)).status;
    expect(last).toBe(429);
  });

  it('on the profile: badge and file for verified advocates only, by visibility', async () => {
    const [a, b] = [await advocate('A'), await advocate('B')];
    const [c, s] = [await person(app, 'client'), await student()];
    expect((await as(b).patch('/v1/advocates/me', { openToWork: true })).status).toBe(200);
    const profile = async (p: Person) => (await as(p).get(`/v1/advocates/${b.id}`)).body;
    expect(await profile(a)).toMatchObject({ openToWork: true, hasResume: false });
    for (const p of [c, s]) {
      const seen = await profile(p);
      expect(seen.id).toBe(b.id);
      expect(seen).not.toHaveProperty('openToWork');
      expect(seen).not.toHaveProperty('hasResume');
    }
    const file = async (p: Person) => (await as(p).get(`/v1/advocates/${b.id}/resume`)).status;
    const cv = await saved(b);
    expect(await file(a)).toBe(404); // only_me
    await as(b).put('/v1/resume', { fileId: cv.id, visibility: 'verified' });
    expect(await profile(a)).toMatchObject({ hasResume: true });
    const got = await as(a).get(`/v1/advocates/${b.id}/resume`);
    expect((await getBytes(app, got.body.url)).body.equals(cv.bytes)).toBe(true);
    expect([await file(s), await file(c)]).toEqual([403, 403]);
    await db.insertInto('blocks').values({ blocker_id: b.id, blocked_id: a.id }).execute();
    expect(await file(a)).toBe(404);
  });
});

// --- retention --------------------------------------------------------------------------------------------
describe('retention', () => {
  const job = () => PERIODIC_JOBS.find((j) => j.name === 'purge.careers')!;

  it('CVs go 180 days after closing, closed listings after 24 months; report mode deletes nothing', async () => {
    const { poster, post, jobId } = await scene();
    const fresh = await post('Closed lately');
    const s = await student();
    const [old, recent] = [await upload(s), await upload(s)];
    const a1 = await applied(s, jobId, { resumeFileId: old.id, note: 'Private' });
    const a2 = await applied(s, fresh, { resumeFileId: recent.id });
    for (const id of [jobId, fresh]) {
      await as(poster).post(`/v1/jobs/${id}/close`, { reason: 'filled' });
    }
    const closedFor = (id: string, interval: string) =>
      db
        .updateTable('jobs')
        .set({ closed_at: sql<Date>`now() - ${interval}::interval` })
        .where('id', '=', id)
        .execute();
    await closedFor(jobId, '181 days');
    await closedFor(fresh, '179 days');

    expect(job().destructive).toBe(true);
    expect(await job().run('report')).toEqual({ wouldEraseCvs: 1, wouldDeleteListings: 0 });
    expect((await application(a1)).resume_file_id).toBe(old.id);
    expect(await released(old.id)).toBe(false);

    expect(await job().run('delete')).toEqual({ erasedCvs: 1, deletedListings: 0 });
    expect(await application(a1)).toMatchObject({
      status: 'submitted',
      resume_file_id: null,
      note: null,
    });
    expect(await released(old.id)).toBe(true);
    expect((await application(a2)).resume_file_id).toBe(recent.id);
    expect((await as(s).get('/v1/jobs/applications/mine')).body.items).toHaveLength(2);

    await closedFor(jobId, '25 months');
    expect(await job().run('report')).toEqual({ wouldEraseCvs: 0, wouldDeleteListings: 1 });
    expect(await job().run('delete')).toEqual({ erasedCvs: 0, deletedListings: 1 });
    expect((await as(s).get('/v1/jobs/applications/mine')).body.items).toHaveLength(1);
  });

  it('deleting a listing erases its CVs at once and the rows after 30 days', async () => {
    const { poster, jobId } = await scene();
    const s = await student();
    const cv = await upload(s);
    await applied(s, jobId, { resumeFileId: cv.id });
    expect((await as(poster).del(`/v1/jobs/${jobId}`)).status).toBe(204);
    expect(await released(cv.id)).toBe(true);
    expect(await job().run('delete')).toEqual({ erasedCvs: 0, deletedListings: 0 });
    await db
      .updateTable('jobs')
      .set({ deleted_at: sql<Date>`now() - interval '31 days'` })
      .execute();
    expect(await job().run('delete')).toEqual({ erasedCvs: 0, deletedListings: 1 });
  });

  it('account purge: the poster’s listings go and the applicants get their files released', async () => {
    const { poster, jobId } = await scene();
    const [s, b] = [await student(), await advocate('B')];
    const cv = await upload(s);
    await applied(s, jobId, { resumeFileId: cv.id });
    const keep = await saved(b);
    await applied(b, jobId, {});
    const used = async () =>
      Number(
        (
          await db
            .selectFrom('storage_usage')
            .select('bytes_used')
            .where('user_id', '=', s.id)
            .executeTakeFirstOrThrow()
        ).bytes_used,
      );
    expect(await used()).toBe(cv.bytes.length);
    const due = (p: Person) =>
      db
        .updateTable('users')
        .set({ deletion_requested_at: sql<Date>`now() - interval '31 days'` })
        .where('id', '=', p.id)
        .execute();
    await due(poster);
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });
    expect(await released(cv.id)).toBe(true);
    expect(await used()).toBe(0);
    expect(await released(keep.id)).toBe(false); // still b's saved résumé
    expect(await db.selectFrom('jobs').selectAll().execute()).toEqual([]);
    await due(b); // an applicant with a résumé can be purged too
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });
    expect(await released(keep.id)).toBe(true);
  });
});

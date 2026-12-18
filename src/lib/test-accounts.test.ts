import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../tests/helpers/admin.js';
import { bearer, signUpWithGoogle, testDevice } from '../../tests/helpers/auth.js';
import { resetState } from '../../tests/helpers/db.js';
import { insertCourt } from '../../tests/helpers/enrolment.js';
import { call, person, PUNE, responder, northKm, type Person } from '../../tests/helpers/people.js';
import { createApp } from '../app.js';
import { db } from '../db/kysely.js';
import { purgeTestAccount } from '../jobs/purge-accounts.js';
import { findRequestCandidates, findSosCandidates } from '../modules/advocates/locations.repo.js';
import { balanceOf, grantStartingCredits } from '../modules/credits/credits.service.js';
import { generateIdNumber, generateQrToken } from '../modules/digital-id/digital-id.config.js';
import { main as createTestAccount } from '../scripts/test-account-create.js';
import { setPushProviderForTests } from './providers/index.js';
import { isBlockedEitherWay } from './blocks.js';

const app = createApp();
beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => setPushProviderForTests(null));
beforeEach(resetState);

const markTest = (p: Person) =>
  db.updateTable('users').set({ is_test_account: true }).where('id', '=', p.id).execute();
const ids = (r: request.Response) => ((r.body.items ?? []) as { id: string }[]).map((x) => x.id);

/** A real and a test version of the same setup, side by side in Pune. */
async function worlds() {
  const court = await insertCourt({ name: 'District Court Pune Iso' });
  const real = await responder(app, northKm(1), { name: 'Real Advocate' });
  const test = await responder(app, northKm(1), { name: 'Test Advocate' });
  const realClient = await person(app, 'client', 'Real Client');
  const testClient = await person(app, 'client', 'Test Client');
  for (const p of [test, testClient]) await markTest(p);
  for (const p of [real, test]) {
    await db
      .updateTable('advocate_profiles')
      .set({ primary_court_id: court, bar_association: 'Pune Bar Association' })
      .where('user_id', '=', p.id)
      .execute();
  }
  return { court, real, test, realClient, testClient };
}

describe('test accounts: isolation', () => {
  it('nearby, search and profile: each world sees only its own advocates', async () => {
    const w = await worlds();
    const nearby = (p: Person) =>
      call(app, p.token).get(`/v1/advocates/nearby?lat=${PUNE.lat}&lng=${PUNE.lng}`);
    expect(ids(await nearby(w.realClient))).toEqual([w.real.id]);
    expect(ids(await nearby(w.testClient))).toEqual([w.test.id]);
    const search = (p: Person) => call(app, p.token).get('/v1/advocates/search?q=Advocate');
    expect(ids(await search(w.realClient))).toEqual([w.real.id]);
    expect(ids(await search(w.testClient))).toEqual([w.test.id]);
    expect((await call(app, w.realClient.token).get(`/v1/advocates/${w.test.id}`)).status).toBe(
      404,
    );
    expect((await call(app, w.testClient.token).get(`/v1/advocates/${w.real.id}`)).status).toBe(
      404,
    );
    expect((await call(app, w.testClient.token).get(`/v1/advocates/${w.test.id}`)).status).toBe(
      200,
    );
  });

  it('bar directory: counts and members per world', async () => {
    const w = await worlds();
    const list = async (p: Person) =>
      (await call(app, p.token).get(`/v1/bar-directory/courts/${w.court}/advocates`)).body;
    const other = await responder(app, null, { name: 'Real Viewer' });
    expect(ids({ body: await list(other) } as request.Response)).toEqual([w.real.id]);
    const testViewer = await responder(app, null, { name: 'Test Viewer' });
    await markTest(testViewer);
    expect(ids({ body: await list(testViewer) } as request.Response)).toEqual([w.test.id]);
  });

  it('SOS responders: alerts go only to the same world', async () => {
    const w = await worlds();
    const near = (requester: string) =>
      findSosCandidates(db, { requester, at: PUNE, bandKm: 5, exclude: [], limit: 50 });
    expect((await near(w.realClient.id)).map((r) => r.id)).toEqual([w.real.id]);
    expect((await near(w.testClient.id)).map((r) => r.id)).toEqual([w.test.id]);
  });

  it('open client requests (15d): pushes and the advocate list stay in one world', async () => {
    const w = await worlds();
    const r = await call(app, w.testClient.token).post('/v1/open-requests', {
      matterType: 'criminal',
      description: 'Need help with a bail matter for my brother, hearing next week.',
      areaText: 'Shivajinagar, Pune',
      urgency: 'this_week',
      preferredMode: 'in_person',
      ...northKm(1.3),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const found = await findRequestCandidates(db, {
      requestId: r.body.id,
      clientId: w.testClient.id,
      matterType: 'criminal',
      km: 10,
      limit: 50,
    });
    expect(found).toEqual([w.test.id]);
    expect(ids(await call(app, w.real.token).get('/v1/open-requests/feed'))).not.toContain(
      r.body.id,
    );
    expect(ids(await call(app, w.test.token).get('/v1/open-requests/feed'))).toContain(r.body.id);
    expect((await call(app, w.real.token).get(`/v1/open-requests/${r.body.id}`)).status).toBe(404);
  });

  it('consultations (15): a client can only ask an advocate of the same world', async () => {
    const w = await worlds();
    const ask = (p: Person, advocateId: string) =>
      call(app, p.token).post('/v1/consultations', {
        advocateId,
        matterType: 'criminal',
        description: 'Bail question for a relative, please advise on the next steps.',
        preferredMode: 'call',
      });
    expect((await ask(w.realClient, w.test.id)).status).toBe(404);
    expect((await ask(w.testClient, w.real.id)).status).toBe(404);
    expect((await ask(w.testClient, w.test.id)).status).toBe(201);
  });

  it('chat (16): no direct chat and no group across worlds', async () => {
    const w = await worlds();
    const start = (p: Person, to: Person) =>
      call(app, p.token).post('/v1/chats', { memberIds: [to.id] });
    expect((await start(w.real, w.test)).status).toBe(404);
    expect((await start(w.test, w.real)).status).toBe(404);
    const g = await call(app, w.test.token).post('/v1/chats/groups', {
      title: 'Mixed',
      memberIds: [w.real.id],
    });
    expect(g.status).toBe(422);
    expect(g.body.error.code).toBe('MEMBERS_NOT_AVAILABLE');
    expect(await isBlockedEitherWay(db, w.real.id, w.test.id)).toBe(true);
  });

  it('careers (19): listings and applications stay in one world', async () => {
    const w = await worlds();
    const job = await call(app, w.test.token).post('/v1/jobs', {
      title: 'Junior associate, civil side',
      orgName: 'Test Chambers',
      kind: 'associate',
      description: 'Drafting, filing and appearing for dates in the civil courts.',
      practiceAreas: ['civil'],
      city: 'Pune',
      workMode: 'on_site',
    });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    const mod = await signedInAdmin(app, ['moderator']);
    const ok = await call(app, mod.accessToken).post(
      `/v1/admin/careers/jobs/${job.body.id}/approve`,
    );
    expect(ok.status).toBe(200);
    expect(ids(await call(app, w.real.token).get('/v1/jobs'))).not.toContain(job.body.id);
    expect((await call(app, w.real.token).get(`/v1/jobs/${job.body.id}`)).status).toBe(404);
    const testReader = await responder(app, null, { name: 'Test Reader' });
    await markTest(testReader);
    expect(ids(await call(app, testReader.token).get('/v1/jobs'))).toContain(job.body.id);
  });

  it('public pages (QR verify, résumé link) never show a test account', async () => {
    const w = await worlds();
    const qrToken = generateQrToken();
    await db
      .insertInto('digital_ids')
      .values({ advocate_id: w.test.id, id_number: generateIdNumber('MAH'), qr_token: qrToken })
      .execute();
    expect((await request(app).get(`/v1/public/verify/${qrToken}`)).status).toBe(404);
    await db
      .updateTable('users')
      .set({ is_test_account: false })
      .where('id', '=', w.test.id)
      .execute();
    expect((await request(app).get(`/v1/public/verify/${qrToken}`)).status).toBe(200);
  });
});

describe('test accounts: credits, flag and scripts', () => {
  it('no starting credits for a test account', async () => {
    const w = await worlds();
    const given = await db
      .transaction()
      .execute((trx) =>
        grantStartingCredits(trx, w.test.id, `MAH/${randomUUID().slice(0, 4)}/2015`),
      );
    expect(given).toBe(false);
    expect(await balanceOf(db, w.test.id)).toBe(0);
    const real = await db
      .transaction()
      .execute((trx) =>
        grantStartingCredits(trx, w.real.id, `MAH/${randomUUID().slice(0, 4)}/2016`),
      );
    expect(real).toBe(true);
  });

  it('the flag can never be set or seen through the API', async () => {
    const s = await signUpWithGoogle(app, { role: 'client', device: testDevice() });
    const raw = await request(app)
      .post('/v1/auth/signup')
      .send({
        fullName: 'Sneaky Person',
        email: `sneaky-${randomUUID().slice(0, 6)}@example.com`,
        phone: '9123456780',
        password: `Lt1!${randomUUID()}`,
        role: 'client',
        isTestAccount: true,
        is_test_account: true,
        device: testDevice(),
      });
    expect([201, 400]).toContain(raw.status);
    const patch = await request(app)
      .patch('/v1/me')
      .set(bearer(s.accessToken))
      .send({ isTestAccount: true });
    expect(patch.status).toBe(400);
    const me = await request(app).get('/v1/me').set(bearer(s.accessToken));
    expect(JSON.stringify(me.body)).not.toMatch(/test_?account/i);
    const flags = await db
      .selectFrom('users')
      .select('is_test_account')
      .where('is_test_account', '=', true)
      .execute();
    expect(flags).toHaveLength(0);
  });

  it('admin list shows the flag and filters by it', async () => {
    const w = await worlds();
    const admin = await signedInAdmin(app, ['verifier']);
    const all = await call(app, admin.accessToken).get('/v1/admin/users?testAccount=true');
    expect(all.status).toBe(200);
    expect(ids(all).sort()).toEqual([w.test.id, w.testClient.id].sort());
    expect(all.body.items.every((u: { isTestAccount: boolean }) => u.isTestAccount)).toBe(true);
    const realOnly = await call(app, admin.accessToken).get('/v1/admin/users?testAccount=false');
    expect(ids(realOnly)).not.toContain(w.test.id);
  });

  it('create + delete scripts: only test accounts, delete erases at once', async () => {
    const email = `qa-${randomUUID().slice(0, 6)}@example.com`;
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => (
      out.push(String(s)),
      true
    )) as typeof process.stdout.write;
    let code: number;
    try {
      code = await createTestAccount([
        '--email',
        email,
        '--name',
        'QA Advocate',
        '--phone',
        '9000000123',
        '--role',
        'advocate',
      ]);
    } finally {
      process.stdout.write = write;
    }
    expect(code).toBe(0);
    const row = await db
      .selectFrom('users')
      .select(['id', 'is_test_account', 'role'])
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ is_test_account: true, role: 'advocate' });
    const password = /Password \(shown once\): (\S+)/.exec(out.join(''))?.[1];
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ identifier: email, password, device: testDevice() });
    expect(login.status).toBe(200);

    const real = await person(app, 'client', 'Real One');
    expect(await purgeTestAccount(real.id)).toBe(false);
    expect(await purgeTestAccount(row.id)).toBe(true);
    expect(
      await db.selectFrom('users').select('id').where('id', '=', row.id).executeTakeFirst(),
    ).toBeUndefined();
    expect(
      await db.selectFrom('users').select('id').where('id', '=', real.id).executeTakeFirst(),
    ).toBeDefined();
  });
});

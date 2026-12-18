import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import {
  call,
  person,
  PUNE,
  northKm,
  responder,
  type Person,
} from '../../../tests/helpers/people.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { purgeTestAccount } from '../../jobs/purge-accounts.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import { countProxyToPurge, runProxyTick } from './proxy.service.js';

const app = createApp();
beforeAll(() =>
  setPushProviderForTests({ name: 'log', send: async () => ({ ok: true, messageId: 'x' }) }),
);
afterAll(() => setPushProviderForTests(null));
beforeEach(resetState);

const P = '/v1/proxy-requests';
const as = (p: Person) => call(app, p.token);
const H = 3600_000;
const inHours = (h: number) => new Date(Date.now() + h * H).toISOString();
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));

async function court(
  name = 'District Court Pune Proxy',
  at: { lat: number; lng: number } | null = PUNE,
) {
  const id = await insertCourt({ name, district: 'Pune' });
  if (at) {
    await sql`update courts set location = ST_SetSRID(ST_MakePoint(${at.lng}::float8, ${at.lat}::float8), 4326)::geography where id = ${id}`.execute(
      db,
    );
  }
  return id;
}
async function adv(
  name: string,
  at: { lat: number; lng: number } | null,
  courtId: string | null = null,
  available = true,
) {
  const p = await responder(app, at, { name, available });
  if (courtId) {
    await db
      .updateTable('advocate_profiles')
      .set({ primary_court_id: courtId })
      .where('user_id', '=', p.id)
      .execute();
  }
  return p;
}
const body = (courtId: string, over: object = {}) => ({
  courtId,
  neededAt: inHours(24),
  kind: 'appearance',
  matter: 'Bail application',
  stage: 'Arguments',
  caseType: 'criminal',
  courtroom: 'Hall 4',
  itemNo: 12,
  instructions: 'Ask for a short date. Client in custody.',
  feePaise: 150000,
  ...over,
});
async function create(p: Person, b: object) {
  const r = await as(p).post(P, b);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string } & Record<string, unknown>;
}
const nearIds = async (p: Person) =>
  ((await as(p).get(`${P}?scope=near`)).body.items as { id: string }[]).map((x) => x.id);
const pushes = async (p: Person, type: string) => {
  await pause();
  return db
    .selectFrom('notifications')
    .select(['type', 'title', 'body', 'data'])
    .where('user_id', '=', p.id)
    .where('type', '=', type)
    .execute();
};

/** A1 + A2 share the court; A3 is 5 km from the court; A4 is 60 km away. */
async function setup() {
  const c = await court();
  const A1 = await adv('Adv Requester', northKm(1), c);
  const A2 = await adv('Adv Same Court', null, c);
  const A3 = await adv('Adv Five Km', northKm(5));
  const A4 = await adv('Adv Far', northKm(60));
  return { c, A1, A2, A3, A4 };
}

describe('proxy: create, visibility, push', () => {
  it('matches by primary court, 10 km and district; far / client / unverified / blocked can’t', async () => {
    const { c, A1, A2, A3, A4 } = await setup();
    const r = await create(A1, body(c));
    expect(r).toMatchObject({ status: 'open', myRole: 'requester', feePaise: 150000 });
    expect(r.details).toMatchObject({
      courtroom: 'Hall 4',
      itemNo: 12,
      instructions: expect.any(String),
    });
    expect(await nearIds(A2)).toEqual([r.id]);
    expect(await nearIds(A3)).toEqual([r.id]);
    expect(await nearIds(A4)).toEqual([]);
    expect((await as(A4).get(`${P}/${r.id}`)).status).toBe(404);
    // generic push to the matching available ones only
    const p2 = await pushes(A2, 'proxy.nearby');
    expect(p2).toHaveLength(1);
    expect(p2[0]).toMatchObject({ title: 'Proxy request nearby' });
    expect(JSON.stringify(p2)).not.toMatch(/Bail|Hall|custody/);
    expect(await pushes(A3, 'proxy.nearby')).toHaveLength(1);
    expect(await pushes(A4, 'proxy.nearby')).toHaveLength(0);
    // district fallback when the court has no point
    const noPoint = await court('Family Court Pune', null);
    const A5 = await adv('Adv Pune District', null, await court('Small Causes Pune', null));
    const r2 = await create(A1, body(noPoint));
    expect(await nearIds(A5)).toContain(r2.id);
    // client 403, unverified 403, no token 401
    const cl = await person(app, 'client');
    expect((await as(cl).get(P)).status).toBe(403);
    const un = await responder(app, null, { name: 'Unverified', status: 'pending' });
    const unr = await as(un).post(P, body(c));
    expect(unr.status).toBe(403);
    expect(unr.body.error.code).toBe('ADVOCATE_NOT_VERIFIED');
    expect((await request(app).get(P)).status).toBe(401);
    // blocks hide both ways
    await as(A2).post(`/v1/users/${A1.id}/block`);
    expect(await nearIds(A2)).toEqual([]);
    expect((await as(A2).get(`${P}/${r.id}`)).status).toBe(404);
    expect((await as(A2).post(`${P}/${r.id}/accept`)).status).toBe(404);
  });

  it('test accounts and real accounts never see each other’s requests', async () => {
    const { c, A1, A2 } = await setup();
    const T = await adv('Adv Test World', null, c);
    await db.updateTable('users').set({ is_test_account: true }).where('id', '=', T.id).execute();
    const real = await create(A1, body(c));
    expect(await pushes(T, 'proxy.nearby')).toHaveLength(0);
    expect(await nearIds(T)).toEqual([]);
    expect((await as(T).post(`${P}/${real.id}/accept`)).status).toBe(404);
    const fake = await create(T, body(c));
    expect(await nearIds(A2)).toEqual([real.id]);
    expect((await as(A2).get(`${P}/${fake.id}`)).status).toBe(404);
  });

  it('before accepting: no case number, title, courtroom, item or instructions', async () => {
    const { c, A1, A2 } = await setup();
    const r = await create(A1, body(c));
    const seen = (await as(A2).get(`${P}/${r.id}`)).body;
    expect(seen).toMatchObject({
      myRole: 'viewer',
      details: null,
      responder: null,
      stage: 'Arguments',
      caseType: 'criminal',
      matter: 'Bail application',
      feePaise: 150000,
      requester: { id: A1.id, name: 'Adv Requester' },
    });
    expect(JSON.stringify(seen)).not.toMatch(/Hall 4|custody/);
    const raw = await db
      .selectFrom('proxy_requests')
      .select('instructions')
      .where('id', '=', r.id)
      .executeTakeFirstOrThrow();
    expect(raw.instructions).not.toContain('custody');
  });

  it('from a hearing: prefills court, date 11:00 IST, stage, item, courtroom; case details after accept', async () => {
    const { c, A1, A2 } = await setup();
    const kase = await db
      .insertInto('cases')
      .values({
        advocate_id: A1.id,
        title: 'Deshpande v. Kale',
        case_no: 'RCS 412/2024',
        court_id: c,
        case_type: 'civil',
        stage: 'Evidence',
        courtroom: 'Hall 2',
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    const date = new Date(Date.now() + 3 * 24 * H).toISOString().slice(0, 10);
    const h = await db
      .insertInto('hearings')
      .values({ case_id: kase.id, date, purpose: 'Cross-examination', item_no: 7 } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    const r = await create(A1, { hearingId: h.id, kind: 'pass_over', matter: 'Pass over request' });
    expect(r).toMatchObject({
      court: { id: c },
      stage: 'Cross-examination',
      caseType: 'civil',
      neededAt: new Date(`${date}T05:30:00.000Z`).toISOString(),
      details: {
        caseNo: 'RCS 412/2024',
        caseTitle: 'Deshpande v. Kale',
        courtroom: 'Hall 2',
        itemNo: 7,
        hearingId: h.id,
      },
    });
    // someone else's hearing → 404
    expect((await as(A2).post(P, { hearingId: h.id, kind: 'mention', matter: 'x' })).status).toBe(
      404,
    );
    const ok = await as(A2).post(`${P}/${r.id}/accept`);
    expect(ok.status).toBe(200);
    expect(ok.body.details).toMatchObject({
      caseNo: 'RCS 412/2024',
      courtroom: 'Hall 2',
      itemNo: 7,
      hearingId: null,
    });
    const raw = await db
      .selectFrom('proxy_requests')
      .select(['case_no_enc', 'case_title_enc'])
      .where('id', '=', r.id)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(raw)).not.toMatch(/RCS|Deshpande/);
  });
});

describe('proxy: accept, release, withdraw, cancel', () => {
  it('first accept wins; diary entry + reminder; chat; requester told', async () => {
    const { c, A1, A2, A3 } = await setup();
    const r = await create(A1, body(c));
    const [x, y] = await Promise.all([
      as(A2).post(`${P}/${r.id}/accept`),
      as(A3).post(`${P}/${r.id}/accept`),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    const loser = x.status === 409 ? x : y;
    expect(loser.body.error.code).toBe('PROXY_TAKEN');
    const winner = x.status === 200 ? A2 : A3;
    const won = (x.status === 200 ? x : y).body;
    expect(won).toMatchObject({
      status: 'accepted',
      myRole: 'responder',
      details: { instructions: 'Ask for a short date. Client in custody.' },
    });
    const ev = await db
      .selectFrom('diary_events')
      .selectAll()
      .where('proxy_request_id', '=', r.id)
      .executeTakeFirstOrThrow();
    expect(ev).toMatchObject({ advocate_id: winner.id, kind: 'appointment' });
    const rem = await db
      .selectFrom('reminders')
      .select('status')
      .where('source_type', '=', 'diary_event')
      .where('source_id', '=', ev.id)
      .execute();
    expect(rem.map((m) => m.status)).toEqual(['pending']);
    const thread = won.details.chatThreadId as string;
    expect(thread).toBeTruthy();
    const lines = await db
      .selectFrom('messages')
      .select(['kind', 'body'])
      .where('thread_id', '=', thread)
      .execute();
    expect(lines[0]).toMatchObject({ kind: 'system' });
    expect(await pushes(A1, 'proxy.accepted')).toHaveLength(1);
    // no longer in the near list of the others
    expect(await nearIds(x.status === 409 ? A2 : A3)).toEqual([]);
  });

  it('release → open, diary gone, someone else accepts; withdraw too late; cancel keeps the chat', async () => {
    const { c, A1, A2, A3 } = await setup();
    const r = await create(A1, body(c));
    const acc = await as(A2).post(`${P}/${r.id}/accept`);
    const thread = acc.body.details.chatThreadId as string;
    const ev = await db
      .selectFrom('diary_events')
      .select('id')
      .where('proxy_request_id', '=', r.id)
      .executeTakeFirstOrThrow();
    expect((await as(A2).post(`${P}/${r.id}/release`)).status).toBe(404); // requester only
    const rel = await as(A1).post(`${P}/${r.id}/release`);
    expect(rel.body).toMatchObject({ status: 'open', responder: null });
    expect(
      await db
        .selectFrom('diary_events')
        .select('id')
        .where('proxy_request_id', '=', r.id)
        .execute(),
    ).toEqual([]);
    const rem = await db
      .selectFrom('reminders')
      .select('status')
      .where('source_id', '=', ev.id)
      .execute();
    expect(rem.every((m) => m.status === 'cancelled')).toBe(true);
    expect(await pushes(A2, 'proxy.updated')).toHaveLength(1);
    expect((await as(A3).post(`${P}/${r.id}/accept`)).status).toBe(200);
    // withdraw: fine 24 h before; then a request 1 h away is too late
    expect((await as(A3).post(`${P}/${r.id}/withdraw`)).body.status).toBe('open');
    expect((await as(A2).post(`${P}/${r.id}/accept`)).status).toBe(200);
    await db
      .updateTable('proxy_requests')
      .set({ needed_at: new Date(Date.now() + H) })
      .where('id', '=', r.id)
      .execute();
    const late = await as(A2).post(`${P}/${r.id}/withdraw`);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('TOO_LATE_TO_WITHDRAW');
    // cancel: diary gone, chat stays
    expect((await as(A1).post(`${P}/${r.id}/cancel`)).body.status).toBe('cancelled');
    expect(
      await db
        .selectFrom('diary_events')
        .select('id')
        .where('proxy_request_id', '=', r.id)
        .execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom('chat_threads').select('id').where('id', '=', thread).execute(),
    ).toHaveLength(1);
    expect((await as(A1).patch(`${P}/${r.id}`, { matter: 'x y' })).status).toBe(409);
  });

  it('expiry, auto-complete, complete and no-show windows; PATCH while open', async () => {
    const { c, A1, A2 } = await setup();
    const a = await create(A1, body(c));
    const b = await create(A1, body(c));
    expect((await as(A1).patch(`${P}/${a.id}`, { feePaise: null, itemNo: 3 })).body).toMatchObject({
      feePaise: null,
    });
    expect((await as(A1).patch(`${P}/${a.id}`, { neededAt: inHours(0.1) })).status).toBe(422);
    expect((await as(A2).patch(`${P}/${a.id}`, { itemNo: 3 })).status).toBe(404);
    await as(A2).post(`${P}/${b.id}/accept`);
    expect((await as(A1).post(`${P}/${b.id}/complete`)).status).toBe(409); // not yet
    await db
      .updateTable('proxy_requests')
      .set({ needed_at: new Date(Date.now() - H) })
      .execute();
    expect(await runProxyTick()).toEqual({ expired: 1, completed: 0 });
    expect((await as(A1).get(`${P}/${a.id}`)).body.status).toBe('expired');
    expect(await pushes(A1, 'proxy.expired')).toHaveLength(1);
    expect((await as(A1).post(`${P}/${b.id}/no-show`)).body.status).toBe('no_show');
    const d = await create(A1, body(c));
    await as(A2).post(`${P}/${d.id}/accept`);
    await db
      .updateTable('proxy_requests')
      .set({ needed_at: new Date(Date.now() - 49 * H) })
      .where('id', '=', d.id)
      .execute();
    expect((await as(A1).post(`${P}/${d.id}/no-show`)).status).toBe(409);
    expect(await runProxyTick()).toEqual({ expired: 0, completed: 1 });
  });
});

describe('proxy: limits, reports, purge', () => {
  it('max 10 running; 422 for a past time; manual needs court + time', async () => {
    const { c, A1 } = await setup();
    for (let i = 0; i < 10; i += 1) await create(A1, body(c));
    const r = await as(A1).post(P, body(c));
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('TOO_MANY_PROXY_REQUESTS');
    const A2 = await adv('Adv Second', null, c);
    expect((await as(A2).post(P, body(c, { neededAt: inHours(-1) }))).body.error.code).toBe(
      'NEEDED_AT_OUT_OF_RANGE',
    );
    const missing = await as(A2).post(P, { kind: 'mention', matter: 'Mention please' });
    expect(missing.status).toBe(400);
    expect(missing.body.error.details.fields[0].path).toBe('courtId');
  });

  it('report → moderator sees only the pre-accept fields → remove cancels, audited', async () => {
    const { c, A1, A2, A3 } = await setup();
    const mod = await signedInAdmin(app, ['moderator']);
    const r = await create(A1, body(c));
    await as(A3).post(`${P}/${r.id}/accept`);
    expect((await as(A1).post(`${P}/${r.id}/report`, { reason: 'spam' })).status).toBe(422);
    const rep = await as(A3).post(`${P}/${r.id}/report`, {
      reason: 'solicitation',
      note: 'Live test',
    });
    expect(rep.status).toBe(201);
    const alert = await db
      .selectFrom('admin_notifications')
      .select(['type', 'data'])
      .where('type', '=', 'content.reported')
      .execute();
    expect(alert).toHaveLength(1);
    expect(JSON.stringify(alert)).not.toMatch(/Bail|custody/);
    const view = await call(app, mod.accessToken).get(`/v1/admin/reports/${rep.body.reportId}`);
    expect(view.status).toBe(200);
    expect(view.body.proxyRequest).toMatchObject({ id: r.id, matter: 'Bail application' });
    expect(JSON.stringify(view.body)).not.toMatch(/custody|Hall 4/);
    const done = await call(app, mod.accessToken).post(
      `/v1/admin/reports/${rep.body.reportId}/resolve`,
      { action: 'remove' },
    );
    expect(done.status).toBe(200);
    expect((await as(A1).get(`${P}/${r.id}`)).body.status).toBe('cancelled');
    expect(
      await db
        .selectFrom('diary_events')
        .select('id')
        .where('proxy_request_id', '=', r.id)
        .execute(),
    ).toEqual([]);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', rep.body.reportId)
      .execute();
    expect(audit.map((a) => a.action)).toContain('report.remove');
    expect(await nearIds(A2)).toEqual([]);
  });

  it('purge report mode counts ended ones only; a purged responder reopens the request', async () => {
    const { c, A1, A2 } = await setup();
    const r = await create(A1, body(c));
    const old = await create(A1, body(c));
    await as(A1).post(`${P}/${old.id}/cancel`);
    await db
      .updateTable('proxy_requests')
      .set({ needed_at: new Date(Date.now() - 200 * 24 * H) })
      .where('id', '=', old.id)
      .execute();
    expect(await countProxyToPurge()).toEqual({ wouldDelete: 1 });
    await as(A2).post(`${P}/${r.id}/accept`);
    await db.updateTable('users').set({ is_test_account: true }).where('id', '=', A2.id).execute();
    expect(await purgeTestAccount(A2.id)).toBe(true);
    const after = await db
      .selectFrom('proxy_requests')
      .select(['status', 'accepted_by'])
      .where('id', '=', r.id)
      .executeTakeFirstOrThrow();
    expect(after).toEqual({ status: 'open', accepted_by: null });
  });
});

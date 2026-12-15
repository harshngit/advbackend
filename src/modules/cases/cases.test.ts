import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, signUpWithGoogle, testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { todayIst } from '../../lib/istDate.js';
import { normalizeSingleLine } from '../../lib/plainText.js';
import { purgeDeletedCases } from './cases.repo.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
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

const paths = (res: request.Response): string[] =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

/** A date `days` from today in India, YYYY-MM-DD. */
function shift(days: number): string {
  const d = new Date(`${todayIst()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const advocate = async () => {
  const r = await signUpWithGoogle(app, { role: 'advocate' });
  return { id: r.user.id, token: r.accessToken, api: api(r.accessToken) };
};

let clientCounter = 0;
async function client() {
  clientCounter += 1;
  const res = await request(app)
    .post('/v1/auth/signup')
    .send({
      fullName: 'Client User',
      email: `client-${randomUUID()}@example.com`,
      phone: `98${String(10_000_000 + clientCounter * 7919).slice(0, 8)}`,
      password: 'correct horse battery',
      role: 'client',
      device: testDevice(),
    });
  if (res.status !== 201) throw new Error(`signup ${res.status}: ${JSON.stringify(res.body)}`);
  return { id: res.body.user.id as string, api: api(res.body.accessToken) };
}

async function newCase(a: ReturnType<typeof api>, body: object = {}) {
  const res = await a.post('/v1/cases', { title: 'Deshpande v. Kale', type: 'civil', ...body });
  if (res.status !== 201) throw new Error(`create ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as { id: string; [k: string]: unknown };
}

const auditActions = async (targetId: string) =>
  (
    await db
      .selectFrom('audit_logs')
      .select('action')
      .where('target_id', '=', targetId)
      .orderBy('created_at')
      .execute()
  ).map((r) => r.action);

// --- auth, role, ownership ----------------------------------------------------------------------
const ID = '0193c4a2-1111-7000-8000-000000000001';
const ROUTES: [string, string][] = [
  ['get', '/v1/cases'],
  ['post', '/v1/cases'],
  ['get', `/v1/cases/${ID}`],
  ['patch', `/v1/cases/${ID}`],
  ['delete', `/v1/cases/${ID}`],
  ['post', `/v1/cases/${ID}/restore`],
  ['get', `/v1/cases/${ID}/hearings`],
  ['post', `/v1/cases/${ID}/hearings`],
  ['patch', `/v1/cases/${ID}/hearings/${ID}`],
  ['delete', `/v1/cases/${ID}/hearings/${ID}`],
  ['get', `/v1/cases/${ID}/notes`],
  ['post', `/v1/cases/${ID}/notes`],
  ['patch', `/v1/cases/${ID}/notes/${ID}`],
  ['delete', `/v1/cases/${ID}/notes/${ID}`],
  ['get', `/v1/cases/${ID}/fees`],
  ['post', `/v1/cases/${ID}/fees`],
  ['patch', `/v1/cases/${ID}/fees/${ID}`],
  ['delete', `/v1/cases/${ID}/fees/${ID}`],
];

describe('auth and role', () => {
  it('401 without a token on every route', async () => {
    for (const [method, path] of ROUTES) {
      const res = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[
        method
      ]!(path).send({});
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('client → 403 FORBIDDEN on every route', async () => {
    const c = await client();
    for (const [method, path] of ROUTES) {
      const res =
        method === 'get'
          ? await c.api.get(path)
          : method === 'post'
            ? await c.api.post(path, {})
            : method === 'patch'
              ? await c.api.patch(path, { title: 'x' })
              : await c.api.del(path);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it("another advocate's case → 404 everywhere, and stays untouched", async () => {
    const owner = await advocate();
    const other = await advocate();
    const c = await newCase(owner.api, { nextHearingOn: shift(3) });
    const hearing = (await owner.api.get(`/v1/cases/${c.id}/hearings`)).body.items[0];
    const note = (await owner.api.post(`/v1/cases/${c.id}/notes`, { body: 'Private' })).body;
    const fee = (
      await owner.api.post(`/v1/cases/${c.id}/fees`, {
        date: shift(0),
        label: 'Fee',
        amountPaise: 100,
      })
    ).body;

    const o = other.api;
    const checks = [
      await o.get(`/v1/cases/${c.id}`),
      await o.patch(`/v1/cases/${c.id}`, { title: 'Hacked' }),
      await o.del(`/v1/cases/${c.id}`),
      await o.post(`/v1/cases/${c.id}/restore`),
      await o.get(`/v1/cases/${c.id}/hearings`),
      await o.post(`/v1/cases/${c.id}/hearings`, { date: shift(1) }),
      await o.patch(`/v1/cases/${c.id}/hearings/${hearing.id}`, { purpose: 'x' }),
      await o.del(`/v1/cases/${c.id}/hearings/${hearing.id}`),
      await o.get(`/v1/cases/${c.id}/notes`),
      await o.post(`/v1/cases/${c.id}/notes`, { body: 'x' }),
      await o.patch(`/v1/cases/${c.id}/notes/${note.id}`, { body: 'x' }),
      await o.del(`/v1/cases/${c.id}/notes/${note.id}`),
      await o.get(`/v1/cases/${c.id}/fees`),
      await o.post(`/v1/cases/${c.id}/fees`, { date: shift(0), label: 'x', amountPaise: 1 }),
      await o.patch(`/v1/cases/${c.id}/fees/${fee.id}`, { received: true }),
      await o.del(`/v1/cases/${c.id}/fees/${fee.id}`),
    ];
    for (const res of checks) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect((await o.get('/v1/cases?status=all')).body.items).toEqual([]);

    const detail = (await owner.api.get(`/v1/cases/${c.id}`)).body;
    expect(detail.title).toBe('Deshpande v. Kale');
    expect(detail.hearings).toHaveLength(1);
    expect(detail.notes).toHaveLength(1);
    expect(detail.fees.feeTotalPaise).toBe(100);
  });

  it('unverified advocates can use cases (any verification status)', async () => {
    const a = await advocate();
    expect((await a.api.post('/v1/cases', { title: 'A', type: 'civil' })).status).toBe(201);
  });
});

// --- cases --------------------------------------------------------------------------------------
describe('POST /v1/cases', () => {
  it('minimal case: title + type, defaults', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    expect(c).toMatchObject({
      title: 'Deshpande v. Kale',
      type: 'civil',
      caseNo: null,
      cnr: null,
      court: null,
      nextHearingOn: null,
      nextHearing: null,
      hearingStatus: 'none',
      disposed: false,
      sharedWithClient: true,
      feesSharedWithClient: false,
      client: null,
      deletedAt: null,
    });
  });

  it('full case: cleans text, normalises CNR and phone, adds the next hearing', async () => {
    const a = await advocate();
    const courtId = await insertCourt({ name: 'Pune District Court' });
    const res = await a.api.post('/v1/cases', {
      title: '  Deshpande   v.\tKale ',
      type: 'property',
      caseNo: 'RCS 412/2024',
      cnr: 'mhpu-010011 872025',
      courtId: courtId,
      courtroom: '12',
      stage: 'Evidence',
      filedOn: '2024-03-01',
      nextHearingOn: shift(4),
      client: { name: 'Suresh Deshpande', phone: '98220 12345' },
      sharedWithClient: false,
      feesSharedWithClient: true,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      title: 'Deshpande v. Kale',
      cnr: 'MHPU010011872025',
      court: { id: courtId, name: 'Pune District Court' },
      nextHearingOn: shift(4),
      nextHearing: { date: shift(4), purpose: null },
      hearingStatus: 'upcoming',
      sharedWithClient: false,
      feesSharedWithClient: true,
      client: { name: 'Suresh Deshpande', phone: '+919822012345', linked: false, invitedAt: null },
    });
  });

  it('validation errors name each field', async () => {
    const a = await advocate();
    const res = await a.api.post('/v1/cases', {
      cnr: 'TOO-SHORT',
      filedOn: '2024-02-30',
      foo: 1,
      client: { name: '', phone: '12345' },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(paths(res)).toEqual(
      expect.arrayContaining([
        'title',
        'type',
        'cnr',
        'filedOn',
        'foo',
        'client.name',
        'client.phone',
      ]),
    );
  });

  it('inviteClient needs a phone; unknown or inactive court → 400 courtId', async () => {
    const a = await advocate();
    const noPhone = await a.api.post('/v1/cases', {
      title: 'A',
      type: 'civil',
      inviteClient: true,
      client: { name: 'X' },
    });
    expect(noPhone.status).toBe(400);
    expect(paths(noPhone)).toEqual(['client.phone']);

    const badCourt = await a.api.post('/v1/cases', {
      title: 'A',
      type: 'civil',
      courtId: randomUUID(),
    });
    expect(badCourt.status).toBe(400);
    expect(paths(badCourt)).toEqual(['courtId']);
  });

  it('a CNR is unique per advocate among live cases (409 CASE_CNR_EXISTS)', async () => {
    const a = await advocate();
    const b = await advocate();
    await newCase(a.api, { cnr: 'MHPU010011872025' });
    const dup = await a.api.post('/v1/cases', {
      title: 'B',
      type: 'civil',
      cnr: 'mhpu010011872025',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CASE_CNR_EXISTS');
    expect(
      (await b.api.post('/v1/cases', { title: 'B', type: 'civil', cnr: 'MHPU010011872025' }))
        .status,
    ).toBe(201);
  });

  it('Idempotency-Key: a repeat returns the first response and creates nothing new', async () => {
    const a = await advocate();
    const key = randomUUID();
    const body = { title: 'Idem', type: 'civil' };
    const first = await a.api.post('/v1/cases', body, { 'Idempotency-Key': key });
    const again = await a.api.post('/v1/cases', body, { 'Idempotency-Key': key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    const n = await db
      .selectFrom('cases')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(n.n)).toBe(1);
    const reused = await a.api.post(
      '/v1/cases',
      { ...body, title: 'Other' },
      { 'Idempotency-Key': key },
    );
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('inviteClient records the invite + audit, links no account and sends nothing', async () => {
    const a = await advocate();
    const c = await newCase(a.api, {
      client: { name: 'Suresh', phone: '9822012345' },
      inviteClient: true,
    });
    const client = c.client as { invitedAt: string | null; linked: boolean };
    expect(client.invitedAt).not.toBeNull();
    expect(client.linked).toBe(false);
    expect(await auditActions(c.id)).toEqual(['case.client_invite']);
    const row = await db
      .selectFrom('cases')
      .select('client_user_id')
      .where('id', '=', c.id)
      .executeTakeFirstOrThrow();
    expect(row.client_user_id).toBeNull();
  });
});

describe('GET /v1/cases', () => {
  it('filters by status, q, type and court; newest first; pages with a cursor', async () => {
    const a = await advocate();
    const courtId = await insertCourt();
    const one = await newCase(a.api, { title: 'Alpha v. Beta', type: 'criminal' });
    const two = await newCase(a.api, {
      title: 'Gamma',
      type: 'civil',
      courtId: courtId,
      client: { name: 'Meera Joshi' },
    });
    const three = await newCase(a.api, { title: 'Delta', type: 'civil' });
    await a.api.patch(`/v1/cases/${three.id}`, { disposed: true });

    const ids = async (q: string) =>
      ((await a.api.get(`/v1/cases${q}`)).body.items as { id: string }[]).map((i) => i.id);

    expect(await ids('')).toEqual([two.id, one.id]);
    expect(await ids('?status=disposed')).toEqual([three.id]);
    expect(await ids('?status=all')).toEqual([three.id, two.id, one.id]);
    expect(await ids('?q=joshi')).toEqual([two.id]);
    expect(await ids('?q=ALPHA')).toEqual([one.id]);
    expect(await ids('?q=%25')).toEqual([]); // wildcards are matched literally
    expect(await ids('?type=criminal')).toEqual([one.id]);
    expect(await ids(`?courtId=${courtId}`)).toEqual([two.id]);

    const p1 = (await a.api.get('/v1/cases?status=all&limit=2')).body;
    expect(p1.items.map((i: { id: string }) => i.id)).toEqual([three.id, two.id]);
    expect(p1.nextCursor).toEqual(expect.any(String));
    const p2 = (
      await a.api.get(`/v1/cases?status=all&limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`)
    ).body;
    expect(p2.items.map((i: { id: string }) => i.id)).toEqual([one.id]);
    expect(p2.nextCursor).toBeNull();
  });

  it('sort=nextHearing: earliest first, cases without a hearing last, keyset pages', async () => {
    const a = await advocate();
    const none = await newCase(a.api, { title: 'No hearing' });
    const later = await newCase(a.api, { title: 'Later', nextHearingOn: shift(9) });
    const soon = await newCase(a.api, { title: 'Soon', nextHearingOn: shift(2) });
    const none2 = await newCase(a.api, { title: 'No hearing 2' });

    const all: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const body = (await a.api.get(`/v1/cases?sort=nextHearing&limit=1${q}`)).body;
      all.push(...body.items.map((i: { id: string }) => i.id));
      cursor = body.nextCursor;
    } while (cursor);
    expect(all).toEqual([soon.id, later.id, none.id, none2.id]);
  });

  it('bad query → 400 naming the field; bad cursor → 400 cursor', async () => {
    const a = await advocate();
    const res = await a.api.get('/v1/cases?status=open&sort=name&limit=500&x=1');
    expect(res.status).toBe(400);
    expect(paths(res)).toEqual(expect.arrayContaining(['status', 'sort', 'limit']));
    const cur = await a.api.get('/v1/cases?cursor=nonsense');
    expect(cur.status).toBe(400);
    expect(paths(cur)).toEqual(['cursor']);
  });
});

describe('PATCH /v1/cases/:id', () => {
  it('edits fields, clears with null, replaces / removes the client', async () => {
    const a = await advocate();
    const c = await newCase(a.api, { stage: 'Filing', client: { name: 'A', phone: '9822012345' } });
    const res = await a.api.patch(`/v1/cases/${c.id}`, {
      title: 'New title',
      stage: null,
      judge: 'Hon. Judge',
      client: { name: 'B' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      title: 'New title',
      stage: null,
      judge: 'Hon. Judge',
      client: { name: 'B', phone: null },
    });
    const cleared = await a.api.patch(`/v1/cases/${c.id}`, { client: null });
    expect(cleared.body.client).toBeNull();
  });

  it('empty body, unknown or null-required fields → 400', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    expect((await a.api.patch(`/v1/cases/${c.id}`, {})).status).toBe(400);
    const res = await a.api.patch(`/v1/cases/${c.id}`, { title: null, advocateId: 'x' });
    expect(res.status).toBe(400);
    expect(paths(res)).toEqual(expect.arrayContaining(['title', 'advocateId']));
  });

  it('disposed: true closes (no new hearings, 409); false reopens', async () => {
    const a = await advocate();
    const c = await newCase(a.api, { nextHearingOn: shift(5) });
    const closed = await a.api.patch(`/v1/cases/${c.id}`, { disposed: true });
    expect(closed.body).toMatchObject({ disposed: true, hearingStatus: 'none' });

    const add = await a.api.post(`/v1/cases/${c.id}/hearings`, { date: shift(6) });
    expect(add.status).toBe(409);
    expect(add.body.error.code).toBe('CASE_DISPOSED');
    const viaPatch = await a.api.patch(`/v1/cases/${c.id}`, { nextHearingOn: shift(6) });
    expect(viaPatch.status).toBe(409);

    const reopened = await a.api.patch(`/v1/cases/${c.id}`, { disposed: false });
    expect(reopened.body).toMatchObject({ disposed: false, hearingStatus: 'upcoming' });
  });

  it('nextHearingOn adds a hearing on that date (only once)', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    await a.api.patch(`/v1/cases/${c.id}`, { nextHearingOn: shift(3) });
    const res = await a.api.patch(`/v1/cases/${c.id}`, { nextHearingOn: shift(3) });
    expect(res.body.nextHearingOn).toBe(shift(3));
    expect((await a.api.get(`/v1/cases/${c.id}/hearings`)).body.items).toHaveLength(1);
  });

  it('CNR change to one already used → 409; share changes and invites are audited', async () => {
    const a = await advocate();
    await newCase(a.api, { cnr: 'MHPU010011872025' });
    const c = await newCase(a.api, { client: { name: 'C', phone: '9822012345' } });
    const dup = await a.api.patch(`/v1/cases/${c.id}`, { cnr: 'MHPU010011872025' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CASE_CNR_EXISTS');

    await a.api.patch(`/v1/cases/${c.id}`, { title: 'Not sensitive' });
    expect(await auditActions(c.id)).toEqual([]);
    await a.api.patch(`/v1/cases/${c.id}`, { sharedWithClient: false });
    await a.api.patch(`/v1/cases/${c.id}`, { sharedWithClient: false }); // no change, no row
    await a.api.patch(`/v1/cases/${c.id}`, { inviteClient: true });
    expect(await auditActions(c.id)).toEqual(['case.share_change', 'case.client_invite']);

    const noPhone = await newCase(a.api);
    const inv = await a.api.patch(`/v1/cases/${noPhone.id}`, { inviteClient: true });
    expect(inv.status).toBe(400);
    expect(paths(inv)).toEqual(['client.phone']);
  });
});

describe('delete, restore, purge', () => {
  it('soft delete → 404; listed under status=deleted; restore brings it back', async () => {
    const a = await advocate();
    const c = await newCase(a.api, { nextHearingOn: shift(2) });
    expect((await a.api.del(`/v1/cases/${c.id}`)).status).toBe(204);
    expect((await a.api.get(`/v1/cases/${c.id}`)).status).toBe(404);
    expect((await a.api.get(`/v1/cases/${c.id}/hearings`)).status).toBe(404);
    expect((await a.api.del(`/v1/cases/${c.id}`)).status).toBe(404);
    expect((await a.api.get('/v1/cases?status=all')).body.items).toEqual([]);

    const deleted = (await a.api.get('/v1/cases?status=deleted')).body.items;
    expect(deleted).toHaveLength(1);
    expect(deleted[0].deletedAt).toEqual(expect.any(String));

    const restored = await a.api.post(`/v1/cases/${c.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ id: c.id, deletedAt: null, nextHearingOn: shift(2) });
    expect((await a.api.post(`/v1/cases/${c.id}/restore`)).status).toBe(404);
    expect(await auditActions(c.id)).toEqual(['case.delete', 'case.restore']);
  });

  it('no restore after 30 days; the purge removes only those', async () => {
    const a = await advocate();
    const old = await newCase(a.api, { title: 'Old' });
    const recent = await newCase(a.api, { title: 'Recent' });
    await a.api.post(`/v1/cases/${old.id}/notes`, { body: 'gone with the case' });
    await a.api.del(`/v1/cases/${old.id}`);
    await a.api.del(`/v1/cases/${recent.id}`);
    await db
      .updateTable('cases')
      .set({ deleted_at: new Date(Date.now() - 31 * 86_400_000) })
      .where('id', '=', old.id)
      .execute();

    expect((await a.api.post(`/v1/cases/${old.id}/restore`)).status).toBe(404);
    const listed = (await a.api.get('/v1/cases?status=deleted')).body.items;
    expect(listed.map((i: { id: string }) => i.id)).toEqual([recent.id]);

    expect(await purgeDeletedCases(db)).toBe(1);
    const left = await db.selectFrom('cases').select('id').execute();
    expect(left.map((r) => r.id)).toEqual([recent.id]);
    expect(await db.selectFrom('case_notes').select('id').execute()).toEqual([]);
  });

  it('restore is refused while another live case uses the same CNR', async () => {
    const a = await advocate();
    const c = await newCase(a.api, { cnr: 'MHPU010011872025' });
    await a.api.del(`/v1/cases/${c.id}`);
    await newCase(a.api, { cnr: 'MHPU010011872025' });
    const res = await a.api.post(`/v1/cases/${c.id}/restore`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CASE_CNR_EXISTS');
  });
});

// --- hearings -----------------------------------------------------------------------------------
describe('hearings and the next hearing', () => {
  it('overdue → record outcome → next date; delete recomputes', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    const past = (
      await a.api.post(`/v1/cases/${c.id}/hearings`, {
        date: shift(-1),
        purpose: 'Arguments',
        courtroom: '12',
        itemNo: 18,
      })
    ).body;
    const future = (
      await a.api.post(`/v1/cases/${c.id}/hearings`, { date: shift(7), purpose: 'Evidence' })
    ).body;
    expect(past).toMatchObject({ caseId: c.id, date: shift(-1), itemNo: 18, outcome: null });

    let detail = (await a.api.get(`/v1/cases/${c.id}`)).body;
    expect(detail).toMatchObject({
      nextHearingOn: shift(-1),
      nextHearing: { date: shift(-1), purpose: 'Arguments' },
      hearingStatus: 'overdue',
    });
    // upcoming first (earliest first), then past (latest first)
    expect(detail.hearings.map((h: { id: string }) => h.id)).toEqual([future.id, past.id]);

    const outcome = await a.api.patch(`/v1/cases/${c.id}/hearings/${past.id}`, {
      outcome: 'Adjourned',
    });
    expect(outcome.status).toBe(200);
    expect(outcome.body.outcome).toBe('Adjourned');
    detail = (await a.api.get(`/v1/cases/${c.id}`)).body;
    expect(detail).toMatchObject({ nextHearingOn: shift(7), hearingStatus: 'upcoming' });

    // outcome: null re-opens it
    await a.api.patch(`/v1/cases/${c.id}/hearings/${past.id}`, { outcome: null });
    expect((await a.api.get(`/v1/cases/${c.id}`)).body.nextHearingOn).toBe(shift(-1));

    expect((await a.api.del(`/v1/cases/${c.id}/hearings/${past.id}`)).status).toBe(204);
    expect((await a.api.del(`/v1/cases/${c.id}/hearings/${future.id}`)).status).toBe(204);
    detail = (await a.api.get(`/v1/cases/${c.id}`)).body;
    expect(detail).toMatchObject({ nextHearingOn: null, nextHearing: null, hearingStatus: 'none' });
    expect((await a.api.del(`/v1/cases/${c.id}/hearings/${past.id}`)).status).toBe(404);
  });

  it("today's hearing → hearingStatus today; outcome allowed today, not for a future date", async () => {
    const a = await advocate();
    const c = await newCase(a.api, { nextHearingOn: shift(0) });
    expect((await a.api.get(`/v1/cases/${c.id}`)).body.hearingStatus).toBe('today');
    const h = (await a.api.get(`/v1/cases/${c.id}/hearings`)).body.items[0];

    const future = (await a.api.post(`/v1/cases/${c.id}/hearings`, { date: shift(1) })).body;
    const early = await a.api.patch(`/v1/cases/${c.id}/hearings/${future.id}`, {
      outcome: 'Too early',
    });
    expect(early.status).toBe(422);
    expect(early.body.error.code).toBe('HEARING_NOT_HELD_YET');
    // moving a held hearing into the future is refused too
    await a.api.patch(`/v1/cases/${c.id}/hearings/${h.id}`, { outcome: 'Done' });
    const moved = await a.api.patch(`/v1/cases/${c.id}/hearings/${h.id}`, { date: shift(2) });
    expect(moved.status).toBe(422);
  });

  it('list: upcoming / past / all with keyset pages; validation; wrong hearing id → 404', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    for (const d of [-3, -1, 2, 5]) {
      await a.api.post(`/v1/cases/${c.id}/hearings`, { date: shift(d) });
    }
    const dates = async (q: string) =>
      (await a.api.get(`/v1/cases/${c.id}/hearings${q}`)).body.items.map(
        (h: { date: string }) => h.date,
      );
    expect(await dates('?when=upcoming')).toEqual([shift(2), shift(5)]);
    expect(await dates('?when=past')).toEqual([shift(-1), shift(-3)]);
    expect(await dates('')).toEqual([shift(5), shift(2), shift(-1), shift(-3)]);

    const p1 = (await a.api.get(`/v1/cases/${c.id}/hearings?limit=3`)).body;
    const p2 = (
      await a.api.get(
        `/v1/cases/${c.id}/hearings?limit=3&cursor=${encodeURIComponent(p1.nextCursor)}`,
      )
    ).body;
    expect(p2.items.map((h: { date: string }) => h.date)).toEqual([shift(-3)]);
    expect(p2.nextCursor).toBeNull();

    const bad = await a.api.post(`/v1/cases/${c.id}/hearings`, { date: 'tomorrow', itemNo: 0 });
    expect(bad.status).toBe(400);
    expect(paths(bad)).toEqual(expect.arrayContaining(['date', 'itemNo']));

    const other = await newCase(a.api);
    const h = (await a.api.get(`/v1/cases/${c.id}/hearings`)).body.items[0];
    expect(
      (await a.api.patch(`/v1/cases/${other.id}/hearings/${h.id}`, { purpose: 'x' })).status,
    ).toBe(404);
  });
});

// --- notes --------------------------------------------------------------------------------------
describe('case notes', () => {
  it('stored encrypted; internal by default; edit and delete by the author', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    const created = await a.api.post(`/v1/cases/${c.id}/notes`, {
      body: 'Ask the client for the 7/12 extract.\r\n\r\n\r\nThen file.',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      body: 'Ask the client for the 7/12 extract.\n\nThen file.',
      internal: true,
      author: { id: a.id },
    });

    const raw = await db
      .selectFrom('case_notes')
      .select('body')
      .where('id', '=', created.body.id)
      .executeTakeFirstOrThrow();
    expect(raw.body).not.toContain('7/12');
    expect(raw.body.startsWith('v1.')).toBe(true);

    const second = (
      await a.api.post(`/v1/cases/${c.id}/notes`, { body: 'Second', internal: false })
    ).body;
    const list = (await a.api.get(`/v1/cases/${c.id}/notes`)).body;
    expect(list.items.map((n: { id: string }) => n.id)).toEqual([second.id, created.body.id]);

    const edited = await a.api.patch(`/v1/cases/${c.id}/notes/${second.id}`, {
      body: 'Edited',
      internal: true,
    });
    expect(edited.body).toMatchObject({ body: 'Edited', internal: true });

    expect((await a.api.del(`/v1/cases/${c.id}/notes/${second.id}`)).status).toBe(204);
    expect((await a.api.patch(`/v1/cases/${c.id}/notes/${second.id}`, { body: 'x' })).status).toBe(
      404,
    );
    expect((await a.api.get(`/v1/cases/${c.id}`)).body.notes).toHaveLength(1);
  });

  it('validation: empty body, too long, unknown field; PATCH needs a field', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    const res = await a.api.post(`/v1/cases/${c.id}/notes`, { body: '   ', color: 'red' });
    expect(res.status).toBe(400);
    expect(paths(res)).toEqual(expect.arrayContaining(['body', 'color']));
    expect((await a.api.post(`/v1/cases/${c.id}/notes`, { body: 'x'.repeat(5001) })).status).toBe(
      400,
    );
    const n = (await a.api.post(`/v1/cases/${c.id}/notes`, { body: 'ok' })).body;
    expect((await a.api.patch(`/v1/cases/${c.id}/notes/${n.id}`, {})).status).toBe(400);
  });
});

// --- fees ---------------------------------------------------------------------------------------
describe('fees', () => {
  it('totals, received and balance in paise; edit and delete', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    const paid = (
      await a.api.post(`/v1/cases/${c.id}/fees`, {
        date: shift(-2),
        label: 'Drafting',
        amountPaise: 500000,
        received: true,
      })
    ).body;
    const pending = await a.api.post(`/v1/cases/${c.id}/fees`, {
      date: shift(-1),
      label: 'Appearance',
      amountPaise: 300000,
    });
    expect(pending.status).toBe(201);
    expect(pending.body).toMatchObject({ amountPaise: 300000, received: false });

    let list = (await a.api.get(`/v1/cases/${c.id}/fees`)).body;
    expect(list).toMatchObject({
      feeTotalPaise: 800000,
      feeReceivedPaise: 500000,
      feeBalancePaise: 300000,
      nextCursor: null,
    });
    expect(list.items.map((f: { id: string }) => f.id)).toEqual([pending.body.id, paid.id]);

    await a.api.patch(`/v1/cases/${c.id}/fees/${pending.body.id}`, { received: true });
    list = (await a.api.get(`/v1/cases/${c.id}/fees`)).body;
    expect(list.feeBalancePaise).toBe(0);

    expect((await a.api.del(`/v1/cases/${c.id}/fees/${paid.id}`)).status).toBe(204);
    const detail = (await a.api.get(`/v1/cases/${c.id}`)).body;
    expect(detail.fees).toEqual({
      feeTotalPaise: 300000,
      feeReceivedPaise: 300000,
      feeBalancePaise: 0,
    });
  });

  it('amountPaise must be a whole positive number of paise', async () => {
    const a = await advocate();
    const c = await newCase(a.api);
    for (const amountPaise of [0, -5, 12.5, '100', 100_000_000_001]) {
      const res = await a.api.post(`/v1/cases/${c.id}/fees`, {
        date: shift(0),
        label: 'X',
        amountPaise,
      });
      expect(res.status, String(amountPaise)).toBe(400);
      expect(paths(res)).toEqual(['amountPaise']);
    }
  });
});

// --- stats + units ------------------------------------------------------------------------------
describe('GET /v1/advocates/me stats.cases', () => {
  it('counts live cases that are not disposed', async () => {
    const a = await advocate();
    await newCase(a.api);
    const disposed = await newCase(a.api);
    const deleted = await newCase(a.api);
    await a.api.patch(`/v1/cases/${disposed.id}`, { disposed: true });
    await a.api.del(`/v1/cases/${deleted.id}`);
    expect((await a.api.get('/v1/advocates/me')).body.stats.cases).toBe(1);
  });
});

describe('helpers', () => {
  it('todayIst turns over at 18:30 UTC', () => {
    expect(todayIst(Date.parse('2026-12-15T18:29:59Z'))).toBe('2026-12-15');
    expect(todayIst(Date.parse('2026-12-15T18:30:00Z'))).toBe('2026-12-16');
  });

  it('cursors round-trip and reject anything else', () => {
    const id = randomUUID();
    expect(decodeCursor(encodeCursor([id]), [isUuidValue])).toEqual([id]);
    expect(() => decodeCursor(encodeCursor(['x']), [isUuidValue])).toThrow();
    expect(() => decodeCursor('%%%', [isUuidValue])).toThrow();
  });

  it('normalizeSingleLine collapses whitespace and control characters', () => {
    expect(normalizeSingleLine(' a\t\nb\u0000c  ')).toBe('a b c');
  });
});

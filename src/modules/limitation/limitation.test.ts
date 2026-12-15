import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { bearer, signUpWithGoogle, testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { addCalendarDays, istDateTimeToUtc, todayIst } from '../../lib/istDate.js';
import { S12_2_METHOD } from './limitation.engine.js';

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
const shift = (days: number) => addCalendarDays(todayIst(), days);

const advocate = async () => {
  const r = await signUpWithGoogle(app, { role: 'advocate' });
  return { id: r.user.id as string, api: api(r.accessToken) };
};

async function client() {
  const res = await request(app)
    .post('/v1/auth/signup')
    .send({
      fullName: 'Client User',
      email: `client-${randomUUID()}@example.com`,
      phone: `96${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      password: 'correct horse battery',
      role: 'client',
      device: testDevice(),
    });
  if (res.status !== 201) throw new Error(`signup ${res.status}`);
  return api(res.body.accessToken);
}

/** A district court under a High Court whose subordinate courts close every Saturday. */
async function courtWithRules(state = 'Maharashtra') {
  const hc = await db
    .insertInto('courts')
    .values({
      name: `High Court ${randomUUID().slice(0, 6)}`,
      kind: 'high_court',
      state,
      subordinate_saturday_rule: 'all_closed',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const dc = await db
    .insertInto('courts')
    .values({
      name: `District Court ${randomUUID().slice(0, 6)}`,
      kind: 'district_court',
      district: 'Pune',
      state,
      parent_court_id: hc.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return dc.id;
}

async function insertRule(values: {
  code: string;
  days?: number;
  months?: number;
  status?: 'draft' | 'approved';
  isActive?: boolean;
  copy?: boolean;
}) {
  await db
    .insertInto('limitation_rules')
    .values({
      code: values.code,
      title: `Rule ${values.code}`,
      statute_ref: 'Limitation Act 1963',
      days: values.days ?? (values.months ? null : 30),
      months: values.months ?? null,
      start_event: 'Date of the order',
      copy_time_excludable: values.copy ?? true,
      status: values.status ?? 'approved',
      is_active: values.isActive ?? true,
    })
    .execute();
}

async function newCase(a: Api) {
  const res = await a.post('/v1/cases', { title: 'Mehta v. Rao', type: 'civil' });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const pendingTimes = async (sourceId: string) =>
  (
    await db
      .selectFrom('reminders')
      .select('fire_at')
      .where('source_id', '=', sourceId)
      .where('status', '=', 'pending')
      .orderBy('fire_at')
      .execute()
  ).map((r) => new Date(r.fire_at).toISOString());

const save = (a: Api, body: object, headers: Record<string, string> = {}) =>
  a.post('/v1/limitation/calculations', { reviewedAck: true, ...body }, headers);

// --- auth and role ------------------------------------------------------------------------------
const ID = '0193c4a2-1111-7000-8000-000000000001';
const ROUTES: [string, string][] = [
  ['get', '/v1/limitation/rules'],
  ['post', '/v1/limitation/calculate'],
  ['post', '/v1/limitation/calculations'],
  ['get', '/v1/limitation/calculations'],
  ['get', `/v1/limitation/calculations/${ID}`],
  ['patch', `/v1/limitation/calculations/${ID}`],
  ['delete', `/v1/limitation/calculations/${ID}`],
];

describe('limitation: auth and role', () => {
  it('401 without a token, 403 for a client, on every route', async () => {
    const c = await client();
    for (const [method, path] of ROUTES) {
      const anon = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[
        method
      ]!(path);
      expect(anon.status, `${method} ${path}`).toBe(401);
      const body = { custom: { days: 30 }, orderDate: shift(0), title: 'x' };
      const res =
        method === 'get'
          ? await c.get(path)
          : method === 'post'
            ? await c.post(path, body)
            : method === 'patch'
              ? await c.patch(path, { title: 'x' })
              : await c.del(path);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });
});

// --- rules --------------------------------------------------------------------------------------
describe('GET /v1/limitation/rules', () => {
  it('lists only approved + active rules; q filters', async () => {
    const a = await advocate();
    await insertRule({ code: 'LA-ART-116A', days: 90 });
    await insertRule({ code: 'LA-ART-113', months: 36 });
    await insertRule({ code: 'DRAFT-1', status: 'draft' });
    await insertRule({ code: 'OFF-1', isActive: false });
    const res = await a.api.get('/v1/limitation/rules');
    expect(res.status).toBe(200);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.items.map((r: { code: string }) => r.code)).toEqual([
      'LA-ART-113',
      'LA-ART-116A',
    ]);
    expect(res.body.items[0].period).toEqual({ days: null, months: 36, text: '3 years' });
    expect(res.body.items[1].period).toEqual({ days: 90, months: null, text: '90 days' });
    const q = await a.api.get('/v1/limitation/rules?q=116');
    expect(q.body.items.map((r: { code: string }) => r.code)).toEqual(['LA-ART-116A']);
  });
});

// --- calculate ----------------------------------------------------------------------------------
describe('POST /v1/limitation/calculate', () => {
  it('custom period + court: raw, adjusted, assumptions incl. s.12(2) method, warnings, disclaimer', async () => {
    const a = await advocate();
    const courtId = await courtWithRules();
    const res = await a.api.post('/v1/limitation/calculate', {
      custom: { days: 30, label: 'Appeal', copyTimeExcludable: true },
      orderDate: '2027-01-15',
      copyAppliedOn: '2027-01-18',
      copyReceivedOn: '2027-02-05',
      courtId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      rule: null,
      custom: true,
      customPeriod: {
        days: 30,
        months: null,
        years: null,
        label: 'Appeal',
        copyTimeExcludable: true,
      },
      court: { id: courtId },
      periodEnd: '2027-02-14',
      copyDaysExcluded: 18,
      rawDeadline: '2027-03-04',
      adjustedDeadline: '2027-03-04',
      latestPossibleDeadline: null,
      certain: true,
      disclaimer: 'For reference only — verify before relying on it.',
    });
    expect(res.body.assumptions).toContain(S12_2_METHOD);
    const w = res.body.warnings.join(' ');
    expect(w).toMatch(/Custom period/);
    expect(w).toMatch(/Court holidays for 2027 are not loaded/);
  });

  it('31 Jan + 1 month → 28 Feb (Sunday → Monday 1 Mar with the court)', async () => {
    const a = await advocate();
    const courtId = await courtWithRules();
    await db
      .insertInto('court_holidays')
      .values({ date: '2027-01-26', name: 'Republic Day', state: 'Maharashtra' })
      .execute();
    const res = await a.api.post('/v1/limitation/calculate', {
      custom: { months: 1 },
      orderDate: '2027-01-31',
      courtId,
    });
    expect(res.status).toBe(200);
    expect(res.body.rawDeadline).toBe('2027-02-28');
    expect(res.body.adjustedDeadline).toBe('2027-03-01');
    expect(res.body.warnings.join(' ')).not.toMatch(/not loaded/);
    const noCourt = await a.api.post('/v1/limitation/calculate', {
      custom: { months: 1 },
      orderDate: '2028-01-31',
    });
    expect(noCourt.body.rawDeadline).toBe('2028-02-29');
    expect(noCourt.body.warnings.join(' ')).toMatch(/No court chosen/);
  });

  it('an approved rule is used; unknown / draft / inactive → 422 LIMITATION_RULE_UNKNOWN', async () => {
    const a = await advocate();
    await insertRule({ code: 'LA-ART-116A', days: 90 });
    await insertRule({ code: 'DRAFT-1', status: 'draft' });
    await insertRule({ code: 'OFF-1', isActive: false });
    const ok = await a.api.post('/v1/limitation/calculate', {
      ruleCode: 'la-art-116a',
      orderDate: '2027-01-01',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.rule).toMatchObject({ code: 'LA-ART-116A', period: { days: 90 } });
    expect(ok.body.rawDeadline).toBe('2027-04-01');
    expect(ok.body.custom).toBe(false);
    for (const code of ['NOPE', 'DRAFT-1', 'OFF-1']) {
      const res = await a.api.post('/v1/limitation/calculate', {
        ruleCode: code,
        orderDate: '2027-01-01',
      });
      expect(res.status, code).toBe(422);
      expect(res.body.error.code).toBe('LIMITATION_RULE_UNKNOWN');
      expect(paths(res)).toEqual(['ruleCode']);
    }
  });

  it('validation names each field', async () => {
    const a = await advocate();
    const bad = async (body: object, path: string) => {
      const res = await a.api.post('/v1/limitation/calculate', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(paths(res), JSON.stringify(res.body)).toContain(path);
    };
    const d = '2027-01-15';
    await bad({ orderDate: d }, 'ruleCode');
    await bad({ ruleCode: 'X', custom: { days: 1 }, orderDate: d }, 'ruleCode');
    await bad({ custom: { days: 1, months: 1 }, orderDate: d }, 'custom.days');
    await bad({ custom: {}, orderDate: d }, 'custom.days');
    await bad({ custom: { days: 0 }, orderDate: d }, 'custom.days');
    await bad({ custom: { days: 1 }, orderDate: '2027-02-30' }, 'orderDate');
    await bad({ custom: { days: 1 }, orderDate: d, copyReceivedOn: '2027-01-20' }, 'copyAppliedOn');
    await bad({ custom: { days: 1 }, orderDate: d, copyAppliedOn: '2027-01-10' }, 'copyAppliedOn');
    await bad(
      {
        custom: { days: 1 },
        orderDate: d,
        copyAppliedOn: '2027-01-20',
        copyReceivedOn: '2027-01-19',
      },
      'copyReceivedOn',
    );
    await bad({ custom: { days: 1 }, orderDate: d, courtId: randomUUID() }, 'courtId');
    await bad({ custom: { days: 1 }, orderDate: d, lastDate: d }, 'lastDate');
  });
});

// --- saved calculations ---------------------------------------------------------------------------
describe('saved calculations', () => {
  it('needs reviewedAck: true', async () => {
    const a = await advocate();
    const body = { custom: { days: 30 }, orderDate: shift(0) };
    const missing = await a.api.post('/v1/limitation/calculations', body);
    expect(missing.status).toBe(400);
    expect(paths(missing)).toContain('reviewedAck');
    const falsy = await a.api.post('/v1/limitation/calculations', { ...body, reviewedAck: false });
    expect(falsy.status).toBe(400);
    expect(paths(falsy)).toEqual(['reviewedAck']);
    expect(await db.selectFrom('limitation_calcs').select('id').execute()).toHaveLength(0);
  });

  it('save: snapshot, case link, diary entry at 10:00 IST, reminders 15/7/2 days before at 09:00 IST', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const courtId = await courtWithRules();
    const res = await save(a.api, {
      custom: { days: 70, label: 'Appeal to HC' },
      orderDate: shift(-10),
      courtId,
      caseId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const last = res.body.adjustedDeadline as string;
    expect(res.body).toMatchObject({
      title: 'Appeal to HC',
      caseId,
      reviewedAck: true,
      custom: true,
      remindersAt: [
        addCalendarDays(last, -15),
        addCalendarDays(last, -7),
        addCalendarDays(last, -2),
      ],
    });
    expect(res.body.daysRemaining).toBe((Date.parse(last) - Date.parse(todayIst())) / 86_400_000);
    expect(await pendingTimes(res.body.id)).toEqual(
      [15, 7, 2].map((d) => istDateTimeToUtc(addCalendarDays(last, -d), '09:00').toISOString()),
    );
    const ev = await a.api.get(`/v1/diary/events/${res.body.diaryEventId}`);
    expect(ev.status).toBe(200);
    expect(ev.body).toMatchObject({
      kind: 'reminder',
      title: 'Last date: Appeal to HC',
      startsAt: istDateTimeToUtc(last, '10:00').toISOString(),
      case: { id: caseId },
      remindBeforeMin: [],
      limitationCalcId: res.body.id,
    });
    const diary = await a.api.get(`/v1/diary?from=${last}&to=${last}&kind=reminder`);
    expect(diary.body.items[0].event.limitationCalcId).toBe(res.body.id);

    const got = await a.api.get(`/v1/limitation/calculations/${res.body.id}`);
    expect(got.body).toMatchObject({
      id: res.body.id,
      adjustedDeadline: last,
      diaryEventId: res.body.diaryEventId,
    });

    // A holiday added later doesn't change a saved result.
    await db
      .insertInto('court_holidays')
      .values({ date: last, name: 'Later', state: 'Maharashtra' })
      .execute();
    expect(
      (await a.api.get(`/v1/limitation/calculations/${res.body.id}`)).body.adjustedDeadline,
    ).toBe(last);
  });

  it('reminders already in the past are dropped; addToDiary: false makes no diary entry', async () => {
    const a = await advocate();
    const res = await save(a.api, { custom: { days: 5 }, orderDate: shift(0), addToDiary: false });
    expect(res.status).toBe(201);
    expect(res.body.diaryEventId).toBeNull();
    expect(res.body.remindersAt).toEqual([shift(3)]);
    expect(await pendingTimes(res.body.id)).toHaveLength(1);
    expect(await db.selectFrom('diary_events').select('id').execute()).toHaveLength(0);
  });

  it('Idempotency-Key replay; list newest first with caseId filter and cursor', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const key = randomUUID();
    const body = { custom: { days: 30 }, orderDate: shift(0), caseId };
    const first = await save(a.api, body, { 'Idempotency-Key': key });
    const again = await save(a.api, body, { 'Idempotency-Key': key });
    expect(again.body.id).toBe(first.body.id);
    const second = await save(a.api, { custom: { days: 40 }, orderDate: shift(0) });
    const third = await save(a.api, { custom: { days: 50 }, orderDate: shift(0) });

    const p1 = await a.api.get('/v1/limitation/calculations?limit=2');
    expect(p1.body.items.map((i: { id: string }) => i.id)).toEqual([third.body.id, second.body.id]);
    const p2 = await a.api.get(`/v1/limitation/calculations?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([first.body.id]);
    expect(p2.body.nextCursor).toBeNull();
    const byCase = await a.api.get(`/v1/limitation/calculations?caseId=${caseId}`);
    expect(byCase.body.items.map((i: { id: string }) => i.id)).toEqual([first.body.id]);
  });

  it("another advocate's calculation is 404; linking to their case is 404", async () => {
    const a = await advocate();
    const b = await advocate();
    const theirCase = await newCase(b.api);
    const saved = await save(a.api, { custom: { days: 30 }, orderDate: shift(0) });
    const id = saved.body.id;
    expect((await b.api.get(`/v1/limitation/calculations/${id}`)).status).toBe(404);
    expect((await b.api.patch(`/v1/limitation/calculations/${id}`, { title: 'x' })).status).toBe(
      404,
    );
    expect((await b.api.del(`/v1/limitation/calculations/${id}`)).status).toBe(404);
    expect((await b.api.get('/v1/limitation/calculations')).body.items).toHaveLength(0);
    expect(
      (await a.api.patch(`/v1/limitation/calculations/${id}`, { caseId: theirCase })).status,
    ).toBe(404);
    expect(
      (await save(a.api, { custom: { days: 30 }, orderDate: shift(0), caseId: theirCase })).status,
    ).toBe(404);
  });

  it('PATCH links a case and renames; the diary entry follows', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const saved = await save(a.api, { custom: { days: 30 }, orderDate: shift(0) });
    const res = await a.api.patch(`/v1/limitation/calculations/${saved.body.id}`, {
      caseId,
      title: 'Appeal',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ caseId, title: 'Appeal' });
    const ev = await a.api.get(`/v1/diary/events/${saved.body.diaryEventId}`);
    expect(ev.body).toMatchObject({ title: 'Last date: Appeal', case: { id: caseId } });
    const unlinked = await a.api.patch(`/v1/limitation/calculations/${saved.body.id}`, {
      caseId: null,
    });
    expect(unlinked.body.caseId).toBeNull();
  });

  it('DELETE removes the diary entry and cancels reminders; deleting the entry first keeps the calc', async () => {
    const a = await advocate();
    const one = await save(a.api, { custom: { days: 30 }, orderDate: shift(0) });
    expect(await pendingTimes(one.body.id)).toHaveLength(3);
    expect((await a.api.del(`/v1/limitation/calculations/${one.body.id}`)).status).toBe(204);
    expect(await pendingTimes(one.body.id)).toHaveLength(0);
    expect((await a.api.get(`/v1/diary/events/${one.body.diaryEventId}`)).status).toBe(404);
    expect((await a.api.get(`/v1/limitation/calculations/${one.body.id}`)).status).toBe(404);

    const two = await save(a.api, { custom: { days: 30 }, orderDate: shift(0) });
    expect((await a.api.del(`/v1/diary/events/${two.body.diaryEventId}`)).status).toBe(204);
    const after = await a.api.get(`/v1/limitation/calculations/${two.body.id}`);
    expect(after.status).toBe(200);
    expect(after.body.diaryEventId).toBeNull();
    expect(await pendingTimes(two.body.id)).toHaveLength(3);
  });

  it('case delete hides the calc and cancels its reminders; restore brings both back; dispose keeps them', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const saved = await save(a.api, { custom: { days: 30 }, orderDate: shift(0), caseId });
    await a.api.del(`/v1/cases/${caseId}`);
    expect(await pendingTimes(saved.body.id)).toHaveLength(0);
    expect((await a.api.get(`/v1/limitation/calculations/${saved.body.id}`)).status).toBe(404);
    await a.api.post(`/v1/cases/${caseId}/restore`);
    expect(await pendingTimes(saved.body.id)).toHaveLength(3);
    expect((await a.api.get(`/v1/limitation/calculations/${saved.body.id}`)).status).toBe(200);
    await a.api.patch(`/v1/cases/${caseId}`, { disposed: true });
    expect(await pendingTimes(saved.body.id)).toHaveLength(3);
  });
});

// --- admin ----------------------------------------------------------------------------------------
describe('admin: limitation rules', () => {
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const audits = (action: string) =>
    db.selectFrom('audit_logs').selectAll().where('action', '=', action).execute();

  it('roles: moderator/super edit; verifier 403; app token / none 401; approve is super only', async () => {
    const mod = (await signedInAdmin(app, ['moderator'], 'Mod')).accessToken;
    const sup = (await signedInAdmin(app, ['super'], 'Sup')).accessToken;
    const ver = (await signedInAdmin(app, ['verifier'], 'Ver')).accessToken;
    const appUser = (await signUpWithGoogle(app, { role: 'advocate' })).accessToken;
    expect((await request(app).get('/v1/admin/limitation-rules').set(auth(mod))).status).toBe(200);
    expect((await request(app).get('/v1/admin/limitation-rules').set(auth(sup))).status).toBe(200);
    expect((await request(app).get('/v1/admin/limitation-rules').set(auth(ver))).status).toBe(403);
    expect((await request(app).get('/v1/admin/limitation-rules').set(bearer(appUser))).status).toBe(
      401,
    );
    expect((await request(app).get('/v1/admin/limitation-rules')).status).toBe(401);

    const created = await request(app)
      .post('/v1/admin/limitation-rules')
      .set(auth(mod))
      .send({ code: 'la-art-116a', title: 'Appeal to HC', statuteRef: 'Art. 116(a)', days: 90 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      code: 'LA-ART-116A',
      status: 'draft',
      isActive: true,
      approvedAt: null,
    });
    const id = created.body.id;
    expect(
      (await request(app).post(`/v1/admin/limitation-rules/${id}/approve`).set(auth(mod))).status,
    ).toBe(403);
    const approved = await request(app)
      .post(`/v1/admin/limitation-rules/${id}/approve`)
      .set(auth(sup));
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'approved' });
    expect(approved.body.approvedAt).not.toBeNull();
    expect(await audits('limitation_rule.create')).toHaveLength(1);
    expect(await audits('limitation_rule.approve')).toHaveLength(1);
    const again = await request(app)
      .post(`/v1/admin/limitation-rules/${id}/approve`)
      .set(auth(sup));
    expect(again.status).toBe(200);
    expect(await audits('limitation_rule.approve')).toHaveLength(1);
  });

  it('create validation; duplicate code 409; editing the period of an approved rule → draft', async () => {
    const mod = (await signedInAdmin(app, ['moderator'])).accessToken;
    const sup = (await signedInAdmin(app, ['super'], 'Sup')).accessToken;
    const a = await advocate();
    const post = (body: object) =>
      request(app).post('/v1/admin/limitation-rules').set(auth(mod)).send(body);
    const both = await post({ code: 'X1', title: 't', statuteRef: 's', days: 1, months: 1 });
    expect(both.status).toBe(400);
    expect(paths(both)).toContain('days');
    const none = await post({ code: 'X1', title: 't', statuteRef: 's' });
    expect(paths(none)).toContain('days');

    const r = await post({ code: 'LA-ART-113', title: 'Suit', statuteRef: 'Art. 113', years: 3 });
    expect(r.body.period).toEqual({ days: null, months: 36, text: '3 years' });
    expect((await post({ code: 'la-art-113', title: 't', statuteRef: 's', days: 1 })).status).toBe(
      409,
    );
    await request(app).post(`/v1/admin/limitation-rules/${r.body.id}/approve`).set(auth(sup));
    expect((await a.api.get('/v1/limitation/rules')).body.items).toHaveLength(1);

    const notes = await request(app)
      .patch(`/v1/admin/limitation-rules/${r.body.id}`)
      .set(auth(mod))
      .send({ notes: 'Residuary' });
    expect(notes.body.status).toBe('approved');
    const period = await request(app)
      .patch(`/v1/admin/limitation-rules/${r.body.id}`)
      .set(auth(mod))
      .send({ days: 1000 });
    expect(period.body).toMatchObject({
      status: 'draft',
      approvedAt: null,
      period: { days: 1000, months: null },
    });
    expect((await a.api.get('/v1/limitation/rules')).body.items).toHaveLength(0);
    expect(await audits('limitation_rule.update')).toHaveLength(2);

    const got = await request(app).get(`/v1/admin/limitation-rules/${r.body.id}`).set(auth(mod));
    expect(got.body.notes).toBe('Residuary');
    const drafts = await request(app).get('/v1/admin/limitation-rules?status=draft').set(auth(mod));
    expect(drafts.body.items).toHaveLength(1);
  });

  it('code rename: saved calculations follow', async () => {
    const mod = (await signedInAdmin(app, ['moderator'])).accessToken;
    const a = await advocate();
    await insertRule({ code: 'OLD-1', days: 30 });
    const saved = await save(a.api, { ruleCode: 'OLD-1', orderDate: shift(0) });
    expect(saved.status).toBe(201);
    const rule = await db
      .selectFrom('limitation_rules')
      .select('id')
      .where('code', '=', 'OLD-1')
      .executeTakeFirstOrThrow();
    const res = await request(app)
      .patch(`/v1/admin/limitation-rules/${rule.id}`)
      .set(auth(mod))
      .send({ code: 'NEW-1' });
    expect(res.status).toBe(200);
    const row = await db
      .selectFrom('limitation_calcs')
      .select('rule_code')
      .where('id', '=', saved.body.id)
      .executeTakeFirstOrThrow();
    expect(row.rule_code).toBe('NEW-1');
  });

  it('CSV import: preview, apply (drafts), re-apply unchanged, bad rows → 400', async () => {
    const mod = (await signedInAdmin(app, ['moderator'])).accessToken;
    const csv = (text: string, apply = false) =>
      request(app)
        .post(`/v1/admin/limitation-rules/import${apply ? '?apply=true' : ''}`)
        .set(auth(mod))
        .set('Content-Type', 'text/csv')
        .send(text);
    const file =
      'code,title,statute_ref,period_days,period_months,start_event,copy_time_excludable,notes,source\n' +
      'LA-ART-116A,Appeal to HC,"Limitation Act 1963, Art. 116(a)",90,,Date of the decree,true,,Act\n' +
      'LA-ART-113,Suit,"Limitation Act 1963, Art. 113",,36,Right to sue accrues,false,Residuary,Act\n';
    const preview = await csv(file);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      applied: false,
      summary: { rows: 2, create: 2, errors: 0 },
    });
    expect(await db.selectFrom('limitation_rules').select('id').execute()).toHaveLength(0);

    const applied = await csv(file, true);
    expect(applied.body).toMatchObject({ applied: true, summary: { create: 2 } });
    const rows = await db
      .selectFrom('limitation_rules')
      .select(['code', 'status', 'months', 'copy_time_excludable'])
      .orderBy('code')
      .execute();
    expect(rows).toEqual([
      { code: 'LA-ART-113', status: 'draft', months: 36, copy_time_excludable: false },
      { code: 'LA-ART-116A', status: 'draft', months: null, copy_time_excludable: true },
    ]);
    expect(await audits('limitation_rule.import')).toHaveLength(1);
    const again = await csv(file, true);
    expect(again.body.summary).toMatchObject({ create: 0, update: 0, unchanged: 2 });

    const bad = await csv(
      'code,title,statute_ref,period_days,period_months\nGOOD-1,t,s,10,\nBAD 1,t,s,10,5\n',
      true,
    );
    expect(bad.status).toBe(400);
    expect(paths(bad)).toEqual(expect.arrayContaining(['rows.2.code', 'rows.2.period_days']));
    const unknownCol = await csv('code,title,statute_ref,colour\nA,t,s,red\n');
    expect(unknownCol.status).toBe(400);
  });
});

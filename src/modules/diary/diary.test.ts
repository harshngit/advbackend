import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, signUpWithGoogle, testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { insertCourt } from '../../../tests/helpers/enrolment.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { addCalendarDays, todayIst } from '../../lib/istDate.js';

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

let clientCounter = 0;
async function client() {
  clientCounter += 1;
  const res = await request(app)
    .post('/v1/auth/signup')
    .send({
      fullName: 'Client User',
      email: `client-${randomUUID()}@example.com`,
      phone: `97${String(10_000_000 + clientCounter * 7919).slice(0, 8)}`,
      password: 'correct horse battery',
      role: 'client',
      device: testDevice(),
    });
  if (res.status !== 201) throw new Error(`signup ${res.status}: ${JSON.stringify(res.body)}`);
  return api(res.body.accessToken);
}

async function newCase(a: Api, body: object = {}) {
  const res = await a.post('/v1/cases', { title: 'Deshpande v. Kale', type: 'civil', ...body });
  if (res.status !== 201) throw new Error(`case ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

async function addHearing(a: Api, caseId: string, date: string, body: object = {}) {
  const res = await a.post(`/v1/cases/${caseId}/hearings`, { date, ...body });
  if (res.status !== 201) throw new Error(`hearing ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

async function addEvent(a: Api, body: object) {
  const res = await a.post('/v1/diary/events', {
    kind: 'appointment',
    title: 'Client meeting',
    ...body,
  });
  if (res.status !== 201) throw new Error(`event ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as { id: string; remindBeforeMin: number[] };
}

async function insertHoliday(values: {
  date: string;
  name: string;
  endDate?: string;
  kind?: 'holiday' | 'vacation';
  state?: string;
  courtId?: string;
  appliesTo?: 'all' | 'high_court' | 'subordinate';
}) {
  const row = await db
    .insertInto('court_holidays')
    .values({
      date: values.date,
      end_date: values.endDate ?? null,
      name: values.name,
      kind: values.kind ?? 'holiday',
      state: values.state ?? null,
      court_id: values.courtId ?? null,
      applies_to: values.appliesTo ?? 'all',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

const setPrimaryCourt = (userId: string, courtId: string) =>
  db
    .updateTable('advocate_profiles')
    .set({ primary_court_id: courtId })
    .where('user_id', '=', userId)
    .execute();

const pending = (sourceId: string) =>
  db
    .selectFrom('reminders')
    .select(['fire_at', 'status', 'type'])
    .where('source_id', '=', sourceId)
    .where('status', '=', 'pending')
    .orderBy('fire_at')
    .execute();

const diary = async (a: Api, from: string, to: string, extra = '') => {
  const res = await a.get(`/v1/diary?from=${from}&to=${to}${extra}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.nextCursor).toBeNull();
  return res.body.items as {
    kind: string;
    id: string;
    date: string;
    startsAt: string;
    allDay: boolean;
    title: string;
    endDate: string | null;
    hearing: { status: string; board: null; court: { name: string } | null } | null;
    holiday: { courts: { id: string }[]; scope: string } | null;
    case: { id: string } | null;
  }[];
};

// --- auth, role, ownership ----------------------------------------------------------------------
const ID = '0193c4a2-1111-7000-8000-000000000001';
const ROUTES: [string, string][] = [
  ['get', `/v1/diary?from=${shift(0)}&to=${shift(1)}`],
  ['get', '/v1/diary/today'],
  ['post', '/v1/diary/events'],
  ['get', `/v1/diary/events/${ID}`],
  ['patch', `/v1/diary/events/${ID}`],
  ['delete', `/v1/diary/events/${ID}`],
];

describe('diary: auth and role', () => {
  it('401 without a token and 403 for a client on every route', async () => {
    const c = await client();
    for (const [method, path] of ROUTES) {
      const anon = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[
        method
      ]!(path);
      expect(anon.status, `${method} ${path}`).toBe(401);
      const res =
        method === 'get'
          ? await c.get(path)
          : method === 'post'
            ? await c.post(path, {
                kind: 'reminder',
                title: 'x',
                startsAt: new Date().toISOString(),
              })
            : method === 'patch'
              ? await c.patch(path, { title: 'x' })
              : await c.del(path);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it("another advocate's entries never show and are 404", async () => {
    const a = await advocate();
    const b = await advocate();
    const caseId = await newCase(a.api);
    await addHearing(a.api, caseId, shift(2));
    const ev = await addEvent(a.api, { startsAt: `${shift(2)}T05:00:00Z` });
    expect(await diary(b.api, shift(0), shift(5))).toHaveLength(0);
    expect((await b.api.get(`/v1/diary/events/${ev.id}`)).status).toBe(404);
    expect((await b.api.patch(`/v1/diary/events/${ev.id}`, { title: 'x' })).status).toBe(404);
    expect((await b.api.del(`/v1/diary/events/${ev.id}`)).status).toBe(404);
    expect(
      (await b.api.get(`/v1/diary?from=${shift(0)}&to=${shift(1)}&caseId=${caseId}`)).status,
    ).toBe(404);
    expect(
      (
        await b.api.post('/v1/diary/events', {
          kind: 'reminder',
          title: 'x',
          startsAt: `${shift(2)}T05:00:00Z`,
          caseId,
        })
      ).status,
    ).toBe(404);
  });
});

// --- GET /v1/diary -------------------------------------------------------------------------------
describe('GET /v1/diary', () => {
  it('validates the range: from > to, more than 92 days, bad dates, unknown params', async () => {
    const a = await advocate();
    const bad = async (q: string, path: string) => {
      const res = await a.api.get(`/v1/diary?${q}`);
      expect(res.status, q).toBe(400);
      expect(paths(res), q).toContain(path);
    };
    await bad(`from=${shift(2)}&to=${shift(1)}`, 'to');
    await bad(`from=${shift(0)}&to=${shift(92)}`, 'to');
    await bad(`from=2027-02-30&to=2027-03-01`, 'from');
    await bad(`to=${shift(1)}`, 'from');
    await bad(`from=${shift(0)}&to=${shift(1)}&kind=meeting`, 'kind.0');
    expect((await a.api.get(`/v1/diary?from=${shift(0)}&to=${shift(91)}`)).status).toBe(200);
    expect((await a.api.get(`/v1/diary?from=${shift(0)}&to=${shift(1)}&x=1`)).status).toBe(400);
  });

  it('merges holidays, hearings and events; all-day items first on their day', async () => {
    const a = await advocate();
    const day = shift(3);
    const caseId = await newCase(a.api, { title: 'Patil v. State' });
    const hid = await addHearing(a.api, caseId, day, { purpose: 'Evidence', itemNo: 7 });
    const appt = await addEvent(a.api, { startsAt: `${day}T09:00:00+05:30`, durationMin: 30 });
    const rem = await addEvent(a.api, {
      kind: 'reminder',
      title: 'Call clerk',
      startsAt: `${day}T08:00:00+05:30`,
    });
    const hol = await insertHoliday({ date: day, name: 'National Day' });

    const items = await diary(a.api, shift(0), shift(5));
    expect(items.map((i) => [i.kind, i.id])).toEqual([
      ['holiday', hol],
      ['hearing', hid],
      ['reminder', rem.id],
      ['appointment', appt.id],
    ]);
    const h = items[1]!;
    expect(h).toMatchObject({
      date: day,
      allDay: true,
      title: 'Patil v. State',
      startsAt: new Date(`${day}T00:00:00+05:30`).toISOString(),
      case: { id: caseId },
      hearing: { status: 'upcoming', board: null },
    });
    expect(items[3]).toMatchObject({ allDay: false, date: day, durationMin: 30 });
    expect(items[0]).toMatchObject({ allDay: true, holiday: { scope: 'national', courts: [] } });
  });

  it('uses India days: 18:45Z on day N is day N+1 in India', async () => {
    const a = await advocate();
    const ev = await addEvent(a.api, { startsAt: `${shift(5)}T18:45:00Z` });
    const next = await diary(a.api, shift(6), shift(6));
    expect(next.map((i) => i.id)).toEqual([ev.id]);
    expect(next[0]!.date).toBe(shift(6));
    expect(await diary(a.api, shift(5), shift(5))).toHaveLength(0);
  });

  it('hearing status: done, overdue, today, upcoming; deleted case hidden, disposed shown', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const overdue = await addHearing(a.api, caseId, shift(-3));
    const done = await addHearing(a.api, caseId, shift(-2));
    await a.api.patch(`/v1/cases/${caseId}/hearings/${done}`, { outcome: 'Adjourned' });
    const today = await addHearing(a.api, caseId, shift(0));
    const upcoming = await addHearing(a.api, caseId, shift(4));

    const disposedCase = await newCase(a.api, { title: 'Closed matter' });
    const disposedHearing = await addHearing(a.api, disposedCase, shift(1));
    await a.api.patch(`/v1/cases/${disposedCase}`, { disposed: true });

    const deletedCase = await newCase(a.api, { title: 'Gone' });
    await addHearing(a.api, deletedCase, shift(1));
    await a.api.del(`/v1/cases/${deletedCase}`);

    const items = await diary(a.api, shift(-5), shift(5), '&kind=hearing');
    const status = Object.fromEntries(items.map((i) => [i.id, i.hearing!.status]));
    expect(status).toEqual({
      [overdue]: 'overdue',
      [done]: 'done',
      [today]: 'today',
      [upcoming]: 'upcoming',
      [disposedHearing]: 'upcoming',
    });
  });

  it('events linked to a deleted case are hidden, and back after restore', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const ev = await addEvent(a.api, { startsAt: `${shift(2)}T05:00:00Z`, caseId });
    expect((await diary(a.api, shift(0), shift(3))).map((i) => i.id)).toContain(ev.id);
    await a.api.del(`/v1/cases/${caseId}`);
    expect(await diary(a.api, shift(0), shift(3))).toHaveLength(0);
    expect((await a.api.get(`/v1/diary/events/${ev.id}`)).status).toBe(404);
    expect(await pending(ev.id)).toHaveLength(0);
    await a.api.post(`/v1/cases/${caseId}/restore`);
    expect((await diary(a.api, shift(0), shift(3))).map((i) => i.id)).toContain(ev.id);
    expect(await pending(ev.id)).toHaveLength(1);
  });

  it('filters by kind and caseId (a case view has no holidays)', async () => {
    const a = await advocate();
    const c1 = await newCase(a.api);
    const c2 = await newCase(a.api, { title: 'Other' });
    const h1 = await addHearing(a.api, c1, shift(1));
    await addHearing(a.api, c2, shift(1));
    const e1 = await addEvent(a.api, { startsAt: `${shift(1)}T05:00:00Z`, caseId: c1 });
    await addEvent(a.api, { kind: 'reminder', title: 'r', startsAt: `${shift(1)}T06:00:00Z` });
    await insertHoliday({ date: shift(1), name: 'Holiday' });

    const byCase = await diary(a.api, shift(0), shift(2), `&caseId=${c1}`);
    expect(byCase.map((i) => i.id).sort()).toEqual([h1, e1.id].sort());
    const kinds = await diary(a.api, shift(0), shift(2), '&kind=reminder,holiday');
    expect(kinds.map((i) => i.kind).sort()).toEqual(['holiday', 'reminder']);
    const repeated = await diary(a.api, shift(0), shift(2), '&kind=appointment&kind=hearing');
    expect(repeated.map((i) => i.kind).sort()).toEqual(['appointment', 'hearing', 'hearing']);
  });

  it('holidays: my courts only (primary + open cases), each once with its courts', async () => {
    const a = await advocate();
    const day = shift(4);
    const pune = await insertCourt({ name: 'Pune District Court', state: 'Maharashtra' });
    const mumbai = await insertCourt({
      name: 'Mumbai District Court',
      district: 'Mumbai',
      state: 'Maharashtra',
    });
    const goa = await insertCourt({
      name: 'Panaji District Court',
      district: 'North Goa',
      state: 'Goa',
    });
    const karnataka = await insertCourt({
      name: 'Bengaluru Court',
      district: 'Bengaluru',
      state: 'Karnataka',
    });
    await setPrimaryCourt(a.id, pune);
    await newCase(a.api, { courtId: mumbai });
    await newCase(a.api, { courtId: goa });
    const closed = await newCase(a.api, { courtId: karnataka });
    await a.api.patch(`/v1/cases/${closed}`, { disposed: true });

    const national = await insertHoliday({ date: day, name: 'National' });
    const mh = await insertHoliday({ date: day, name: 'Maharashtra Day', state: 'Maharashtra' });
    const goaDay = await insertHoliday({ date: day, name: 'Goa Day', state: 'Goa' });
    await insertHoliday({ date: day, name: 'Karnataka Day', state: 'Karnataka' });
    await insertHoliday({
      date: day,
      name: 'HC only',
      state: 'Maharashtra',
      appliesTo: 'high_court',
    });
    const puneOnly = await insertHoliday({ date: day, name: 'Pune local', courtId: pune });
    await insertHoliday({ date: day, name: 'Bengaluru local', courtId: karnataka });
    const vacation = await insertHoliday({
      date: shift(-10),
      endDate: shift(10),
      name: 'Winter vacation',
      kind: 'vacation',
      state: 'Maharashtra',
    });

    const items = await diary(a.api, shift(0), shift(6), '&kind=holiday');
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(Object.keys(byId).sort()).toEqual([national, mh, goaDay, puneOnly, vacation].sort());
    expect(items.filter((i) => i.id === vacation)).toHaveLength(1);
    expect(byId[vacation]).toMatchObject({ date: shift(-10), endDate: shift(10) });
    expect(byId[mh]!.holiday!.courts.map((c) => c.id).sort()).toEqual([mumbai, pune].sort());
    expect(byId[national]!.holiday!.courts).toHaveLength(3);
    expect(byId[goaDay]!.holiday!.courts.map((c) => c.id)).toEqual([goa]);
    expect(byId[puneOnly]!.holiday!.scope).toBe('court');
  });

  it('holidays with no courts at all: national rows only', async () => {
    const a = await advocate();
    const national = await insertHoliday({ date: shift(1), name: 'National' });
    await insertHoliday({ date: shift(1), name: 'State', state: 'Maharashtra' });
    expect((await diary(a.api, shift(0), shift(2))).map((i) => i.id)).toEqual([national]);
  });
});

// --- GET /v1/diary/today --------------------------------------------------------------------------
describe('GET /v1/diary/today', () => {
  it("today's hearings by court then item, events and holidays", async () => {
    const a = await advocate();
    const bCourt = await insertCourt({ name: 'B Court' });
    const aCourt = await insertCourt({ name: 'A Court' });
    const c1 = await newCase(a.api, { courtId: bCourt });
    const c2 = await newCase(a.api, { courtId: aCourt });
    const h1 = await addHearing(a.api, c1, shift(0), { itemNo: 3 });
    const h2 = await addHearing(a.api, c2, shift(0), { itemNo: 9 });
    const h3 = await addHearing(a.api, c2, shift(0), { itemNo: 2 });
    await addHearing(a.api, c2, shift(1));
    const ev = await addEvent(a.api, { startsAt: `${shift(0)}T23:00:00+05:30` });
    const hol = await insertHoliday({ date: shift(0), name: 'Local holiday', courtId: aCourt });

    const res = await a.api.get('/v1/diary/today');
    expect(res.status).toBe(200);
    expect(res.body.date).toBe(todayIst());
    expect(res.body.hearings.map((h: { id: string }) => h.id)).toEqual([h3, h2, h1]);
    expect(res.body.hearings[0].hearing).toMatchObject({
      status: 'today',
      board: null,
      court: { name: 'A Court' },
    });
    expect(res.body.events.map((e: { id: string }) => e.id)).toEqual([ev.id]);
    expect(res.body.holidays.map((e: { id: string }) => e.id)).toEqual([hol]);
  });
});

// --- Diary events ---------------------------------------------------------------------------------
describe('diary events', () => {
  it('creates appointments and reminders with default offsets and reminders rows', async () => {
    const a = await advocate();
    const startsAt = `${shift(3)}T10:30:00+05:30`;
    const appt = await a.api.post('/v1/diary/events', {
      kind: 'appointment',
      title: '  Client   meeting ',
      startsAt,
      durationMin: 45,
      place: 'Chamber',
      note: 'Bring the file\nand receipts',
    });
    expect(appt.status).toBe(201);
    expect(appt.body).toMatchObject({
      kind: 'appointment',
      title: 'Client meeting',
      startsAt: new Date(startsAt).toISOString(),
      durationMin: 45,
      place: 'Chamber',
      note: 'Bring the file\nand receipts',
      case: null,
      remindBeforeMin: [60],
    });
    const apptRows = await pending(appt.body.id);
    expect(apptRows.map((r) => new Date(r.fire_at).toISOString())).toEqual([
      new Date(Date.parse(startsAt) - 60 * 60_000).toISOString(),
    ]);
    expect(apptRows[0]!.type).toBe('diary.reminder');

    const rem = await addEvent(a.api, { kind: 'reminder', title: 'File reply', startsAt });
    expect(rem.remindBeforeMin).toEqual([0]);
    expect((await pending(rem.id)).map((r) => new Date(r.fire_at).toISOString())).toEqual([
      new Date(startsAt).toISOString(),
    ]);

    const three = await addEvent(a.api, { startsAt, remindBeforeMin: [15, 60, 1440] });
    expect(await pending(three.id)).toHaveLength(3);
    const none = await addEvent(a.api, { startsAt, remindBeforeMin: [] });
    expect(await pending(none.id)).toHaveLength(0);
    const past = await addEvent(a.api, { startsAt: `${shift(-1)}T10:00:00Z` });
    expect(await pending(past.id)).toHaveLength(0);

    const got = await a.api.get(`/v1/diary/events/${three.id}`);
    expect(got.status).toBe(200);
    expect(got.body.remindBeforeMin).toEqual([15, 60, 1440]);
  });

  it('validation errors name each field', async () => {
    const a = await advocate();
    const startsAt = `${shift(3)}T10:30:00Z`;
    const bad = async (body: object, path: string) => {
      const res = await a.api.post('/v1/diary/events', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(paths(res), JSON.stringify(res.body)).toContain(path);
    };
    await bad({ kind: 'hearing', title: 'x', startsAt }, 'kind');
    await bad({ kind: 'holiday', title: 'x', startsAt }, 'kind');
    await bad({ kind: 'appointment', startsAt }, 'title');
    await bad({ kind: 'appointment', title: 'x', startsAt: '2027-01-20 10:00' }, 'startsAt');
    await bad(
      { kind: 'appointment', title: 'x', startsAt, remindBeforeMin: [1, 2, 3, 4] },
      'remindBeforeMin',
    );
    await bad(
      { kind: 'appointment', title: 'x', startsAt, remindBeforeMin: [60, 60] },
      'remindBeforeMin',
    );
    await bad(
      { kind: 'appointment', title: 'x', startsAt, remindBeforeMin: [10_081] },
      'remindBeforeMin.0',
    );
    await bad({ kind: 'reminder', title: 'x', startsAt, durationMin: 30 }, 'durationMin');
    await bad({ kind: 'appointment', title: 'x', startsAt, durationMin: 0 }, 'durationMin');
    await bad({ kind: 'appointment', title: 'x', startsAt, colour: 'red' }, 'colour');
    // Several problems at once are all reported.
    const many = await a.api.post('/v1/diary/events', {
      kind: 'appointment',
      title: '',
      startsAt: 'x',
      colour: 1,
    });
    expect(paths(many).sort()).toEqual(['colour', 'startsAt', 'title']);
    const patch = await a.api.patch(`/v1/diary/events/${randomUUID()}`, {});
    expect(patch.status).toBe(400);
  });

  it('links to an own live case only (other / deleted case → 404)', async () => {
    const a = await advocate();
    const b = await advocate();
    const mine = await newCase(a.api);
    const theirs = await newCase(b.api);
    const startsAt = `${shift(3)}T10:30:00Z`;
    const ok = await addEvent(a.api, { startsAt, caseId: mine });
    expect((await a.api.get(`/v1/diary/events/${ok.id}`)).body.case).toMatchObject({ id: mine });
    expect(
      (
        await a.api.post('/v1/diary/events', {
          kind: 'reminder',
          title: 'x',
          startsAt,
          caseId: theirs,
        })
      ).status,
    ).toBe(404);
    expect((await a.api.patch(`/v1/diary/events/${ok.id}`, { caseId: theirs })).status).toBe(404);
    const gone = await newCase(a.api, { title: 'gone' });
    await a.api.del(`/v1/cases/${gone}`);
    expect(
      (
        await a.api.post('/v1/diary/events', {
          kind: 'reminder',
          title: 'x',
          startsAt,
          caseId: gone,
        })
      ).status,
    ).toBe(404);
    const unlinked = await a.api.patch(`/v1/diary/events/${ok.id}`, { caseId: null });
    expect(unlinked.body.case).toBeNull();
  });

  it('Idempotency-Key: replay returns the same entry, a different body is 422', async () => {
    const a = await advocate();
    const key = randomUUID();
    const body = { kind: 'reminder', title: 'Pay court fee', startsAt: `${shift(2)}T04:00:00Z` };
    const first = await a.api.post('/v1/diary/events', body, { 'Idempotency-Key': key });
    const again = await a.api.post('/v1/diary/events', body, { 'Idempotency-Key': key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(await db.selectFrom('diary_events').select('id').execute()).toHaveLength(1);
    const reused = await a.api.post(
      '/v1/diary/events',
      { ...body, title: 'Other' },
      { 'Idempotency-Key': key },
    );
    expect(reused.status).toBe(422);
  });

  it('PATCH moves reminders; [] cancels them; reminder can’t get a duration; DELETE cancels', async () => {
    const a = await advocate();
    const ev = await addEvent(a.api, { startsAt: `${shift(3)}T10:00:00Z`, remindBeforeMin: [60] });
    const moved = await a.api.patch(`/v1/diary/events/${ev.id}`, {
      startsAt: `${shift(4)}T10:00:00Z`,
      title: 'Moved',
      place: null,
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ title: 'Moved', place: null });
    expect((await pending(ev.id)).map((r) => new Date(r.fire_at).toISOString())).toEqual([
      new Date(`${shift(4)}T09:00:00Z`).toISOString(),
    ]);
    const cancelledCount = async () =>
      (
        await db
          .selectFrom('reminders')
          .select('id')
          .where('source_id', '=', ev.id)
          .where('status', '=', 'cancelled')
          .execute()
      ).length;

    await a.api.patch(`/v1/diary/events/${ev.id}`, { remindBeforeMin: [] });
    expect(await pending(ev.id)).toHaveLength(0);
    await a.api.patch(`/v1/diary/events/${ev.id}`, { remindBeforeMin: [30] });
    expect(await pending(ev.id)).toHaveLength(1);

    const rem = await addEvent(a.api, {
      kind: 'reminder',
      title: 'r',
      startsAt: `${shift(3)}T10:00:00Z`,
    });
    const dur = await a.api.patch(`/v1/diary/events/${rem.id}`, { durationMin: 30 });
    expect(dur.status).toBe(400);
    expect(paths(dur)).toEqual(['durationMin']);

    expect((await a.api.del(`/v1/diary/events/${ev.id}`)).status).toBe(204);
    expect(await pending(ev.id)).toHaveLength(0);
    expect(await cancelledCount()).toBe(1);
    expect((await a.api.get(`/v1/diary/events/${ev.id}`)).status).toBe(404);
    expect((await a.api.del(`/v1/diary/events/${ev.id}`)).status).toBe(404);
  });
});

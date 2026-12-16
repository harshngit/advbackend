import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import pino from 'pino';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, setAdvocateStatus } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { person } from '../../../tests/helpers/people.js';
import { putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { runRemindersTick } from '../../jobs/reminders.job.js';
import { logger } from '../../lib/logger.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';
import type { PushMessage } from '../../lib/providers/types.js';
import { searchWords } from '../../lib/search.js';
import { isAttached } from '../files/files.repo.js';

const app = createApp();

const pushes: PushMessage[] = [];
beforeEach(async () => {
  await resetState();
  pushes.length = 0;
  setPushProviderForTests({
    name: 'log',
    async send(m) {
      pushes.push(m);
      return { ok: true, messageId: `fake-${pushes.length}` };
    },
  });
});
afterEach(() => {
  setPushProviderForTests(null);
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
  put: (path: string, body: object) => request(app).put(path).set(bearer(token)).send(body),
  del: (path: string) => request(app).delete(path).set(bearer(token)),
});
type Api = ReturnType<typeof api>;

const paths = (res: request.Response): string[] =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

/** Advocates may use My notes verified or not; the default here is NOT verified. */
async function advocate(name = 'Adv Person', verified = false) {
  const p = await person(app, 'advocate', name);
  if (verified) await setAdvocateStatus(p.id, 'verified');
  return { id: p.id, api: api(p.token) };
}

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const ID = '0193c4a2-1111-7000-8000-000000000001';

type NoteBody = {
  id: string;
  editedAt: string;
  pinned: boolean;
  title: string;
  reminderAt: string | null;
  voice: { fileId: string } | null;
  case: { id: string } | null;
};

async function newNote(a: Api, body: object = { title: 'Arguments', body: 'Point one' }) {
  const res = await a.post('/v1/notes', body);
  if (res.status !== 201) throw new Error(`note ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as NoteBody;
}

async function newCase(a: Api) {
  const res = await a.post('/v1/cases', { title: 'Deshpande v. Kale', type: 'civil' });
  if (res.status !== 201) throw new Error(`case ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

async function voiceUpload(a: Api, options: { complete?: boolean; purpose?: string } = {}) {
  const bytes = Buffer.from(`m4a-${randomUUID()}`);
  const purpose = options.purpose ?? 'note_voice';
  const res = await a.post('/v1/files/uploads', {
    purpose,
    mime: purpose === 'note_voice' ? 'audio/m4a' : 'application/pdf',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(purpose === 'note_voice' && { durationSec: 74 }),
  });
  if (res.status !== 201) throw new Error(`upload ${res.status}: ${JSON.stringify(res.body)}`);
  const put = await putBytes(app, res.body.uploadUrl, res.body.headers, bytes);
  if (!put.ok) throw new Error(`PUT ${put.status}`);
  if (options.complete !== false) {
    const done = await a.post(`/v1/files/${res.body.fileId}/complete`);
    if (done.status !== 200) throw new Error(`complete ${done.status}`);
  }
  return { fileId: res.body.fileId as string, size: bytes.length };
}

const usage = async (userId: string) =>
  Number(
    (
      await db
        .selectFrom('storage_usage')
        .select('bytes_used')
        .where('user_id', '=', userId)
        .executeTakeFirstOrThrow()
    ).bytes_used,
  );

const eventIdOf = async (noteId: string) =>
  (
    await db
      .selectFrom('notes')
      .select('reminder_event_id')
      .where('id', '=', noteId)
      .executeTakeFirstOrThrow()
  ).reminder_event_id;

// --- unit: search words -----------------------------------------------------------------------
describe('searchWords', () => {
  it('splits words, keeps 7/12 and Devanagari, drops quotes and operators', () => {
    expect(searchWords('7/12 extract')).toEqual(['7/12', 'extract']);
    expect(searchWords("sale' & | ! deed:*")).toEqual(['sale', 'deed']);
    expect(searchWords('सातबारा उतारा')).toEqual(['सातबारा', 'उतारा']);
    expect(searchWords('  !!! ')).toEqual([]);
    expect(searchWords('back\\slash')).toEqual(['back', 'slash']);
  });
});

// --- access -----------------------------------------------------------------------------------
describe('access', () => {
  it('401 without a token', async () => {
    expect((await request(app).get('/v1/notes')).status).toBe(401);
    expect((await request(app).post('/v1/notes').send({ title: 'x' })).status).toBe(401);
  });

  it('client → 403; an unverified advocate may use My notes', async () => {
    const c = await person(app, 'client');
    expect((await api(c.token).get('/v1/notes')).status).toBe(403);
    expect((await api(c.token).post('/v1/notes', { title: 'x' })).status).toBe(403);
    const a = await advocate('Unverified');
    expect((await a.api.get('/v1/notes')).status).toBe(200);
    await newNote(a.api);
  });

  it("404 on another advocate's note, on every route", async () => {
    const a = await advocate('Owner');
    const b = await advocate('Other', true);
    const note = await newNote(a.api);
    const id = note.id;
    const { fileId } = await voiceUpload(b.api);
    const calls = [
      b.api.get(`/v1/notes/${id}`),
      b.api.patch(`/v1/notes/${id}`, { title: 'Mine now', ifEditedAt: note.editedAt }),
      b.api.patch(`/v1/notes/${id}`, { pinned: true }),
      b.api.del(`/v1/notes/${id}`),
      b.api.post(`/v1/notes/${id}/restore`),
      b.api.post(`/v1/notes/${id}/reminder`, { at: inMinutes(60) }),
      b.api.put(`/v1/notes/${id}/voice`, { fileId, ifEditedAt: note.editedAt }),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect((await b.api.get('/v1/notes')).body.items).toEqual([]);
    expect((await a.api.get(`/v1/notes/${id}`)).body.pinned).toBe(false);
  });
});

// --- create -----------------------------------------------------------------------------------
describe('create', () => {
  it('text, checklist and case-linked notes', async () => {
    const a = await advocate();
    const text = await newNote(a.api, {
      title: 'Arguments',
      body: 'Limitation point',
      tag: 'arguments',
    });
    expect(text).toMatchObject({
      title: 'Arguments',
      body: 'Limitation point',
      tag: 'arguments',
      pinned: false,
      checklist: [],
      voice: null,
      reminderAt: null,
      case: null,
      deletedAt: null,
    });
    const list = await newNote(a.api, {
      tag: 'todo',
      checklist: [
        { id: 'c1', text: '7/12 extract', done: false },
        { id: 'c2', text: 'Sale deed', done: true },
      ],
    });
    expect(list).toMatchObject({ title: '', body: '', tag: 'todo' });
    expect((list as unknown as { checklist: unknown[] }).checklist).toHaveLength(2);

    const caseId = await newCase(a.api);
    const linked = await newNote(a.api, { body: 'Ask for adjournment', caseId, pinned: true });
    expect(linked).toMatchObject({
      pinned: true,
      case: { id: caseId, title: 'Deshpande v. Kale', caseNo: null },
    });
  });

  it('Idempotency-Key replays the create', async () => {
    const a = await advocate();
    const key = randomUUID();
    const one = await a.api.post('/v1/notes', { title: 'Once' }, { 'Idempotency-Key': key });
    const two = await a.api.post('/v1/notes', { title: 'Once' }, { 'Idempotency-Key': key });
    expect(one.status).toBe(201);
    expect(two.body.id).toBe(one.body.id);
    expect(await db.selectFrom('notes').select('id').execute()).toHaveLength(1);
  });

  it('validation: empty note, tag, checklist rules, unknown fields', async () => {
    const a = await advocate();
    expect(paths(await a.api.post('/v1/notes', {}))).toContain('body');
    expect(paths(await a.api.post('/v1/notes', { title: '  ', body: '' }))).toContain('body');
    expect(paths(await a.api.post('/v1/notes', { title: 'x', tag: 'secret' }))).toContain('tag');
    expect(paths(await a.api.post('/v1/notes', { title: 'x', colour: 'red' }))).toContain('colour');

    const many = Array.from({ length: 201 }, (_, i) => ({
      id: `c${i}`,
      text: 'item',
      done: false,
    }));
    expect(paths(await a.api.post('/v1/notes', { checklist: many }))).toContain('checklist');
    const max = many.slice(0, 200);
    expect((await a.api.post('/v1/notes', { checklist: max })).status).toBe(201);

    const dup = await a.api.post('/v1/notes', {
      checklist: [
        { id: 'c1', text: 'a', done: false },
        { id: 'c1', text: 'b', done: false },
      ],
    });
    expect(paths(dup)).toContain('checklist.1.id');
    const long = await a.api.post('/v1/notes', {
      checklist: [{ id: 'c1', text: 'x'.repeat(501), done: false }],
    });
    expect(paths(long)).toContain('checklist.0.text');
    const noText = await a.api.post('/v1/notes', {
      checklist: [{ id: 'c1', text: ' ', done: false }],
    });
    expect(paths(noText)).toContain('checklist.0.text');
    expect(paths(await a.api.post('/v1/notes', { title: 'x'.repeat(201) }))).toContain('title');
  });

  it("another advocate's case or a deleted case → 404", async () => {
    const a = await advocate();
    const b = await advocate('Other', true);
    const theirs = await newCase(b.api);
    const res = await a.api.post('/v1/notes', { title: 'x', caseId: theirs });
    expect(res.status).toBe(404);
    const mine = await newCase(a.api);
    await a.api.del(`/v1/cases/${mine}`);
    expect((await a.api.post('/v1/notes', { title: 'x', caseId: mine })).status).toBe(404);
    expect(await db.selectFrom('notes').select('id').execute()).toHaveLength(0);
  });
});

// --- list + search ----------------------------------------------------------------------------
describe('list and search', () => {
  it('pinned first, then most recently edited; filters; cursor paging', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const n1 = await newNote(a.api, { title: 'One', tag: 'court' });
    const n2 = await newNote(a.api, { title: 'Two', caseId });
    const n3 = await newNote(a.api, { title: 'Three' });
    await a.api.patch(`/v1/notes/${n1.id}`, { pinned: true });

    const ids = async (qs: string) =>
      (await a.api.get(`/v1/notes${qs}`)).body.items.map((n: { id: string }) => n.id);
    expect(await ids('')).toEqual([n1.id, n3.id, n2.id]);
    expect(await ids('?tag=court')).toEqual([n1.id]);
    expect(await ids(`?caseId=${caseId}`)).toEqual([n2.id]);
    expect(await ids('?pinned=false')).toEqual([n3.id, n2.id]);

    // editing n2 moves it above n3
    await a.api.patch(`/v1/notes/${n2.id}`, { body: 'edited', ifEditedAt: n2.editedAt });
    expect(await ids('')).toEqual([n1.id, n2.id, n3.id]);

    const p1 = await a.api.get('/v1/notes?limit=2');
    expect(p1.body.items.map((n: { id: string }) => n.id)).toEqual([n1.id, n2.id]);
    const p2 = await a.api.get(`/v1/notes?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((n: { id: string }) => n.id)).toEqual([n3.id]);
    expect(p2.body.nextCursor).toBeNull();
    expect((await a.api.get('/v1/notes?cursor=bad')).status).toBe(400);
  });

  it('q: prefix search over title, body and checklist items, incl. Marathi and Hindi', async () => {
    const a = await advocate();
    const other = await advocate('Other');
    const title = await newNote(a.api, { title: 'Adjournment application' });
    const body = await newNote(a.api, { body: 'Cross examination of the witness' });
    const items = await newNote(a.api, {
      tag: 'todo',
      checklist: [{ id: 'c1', text: '7/12 extract from talathi', done: false }],
    });
    const marathi = await newNote(a.api, { body: 'सातबारा उतारा तलाठ्याकडून घ्यायचा आहे' });
    const hindi = await newNote(a.api, { title: 'गवाह का बयान', body: 'अगली तारीख पर' });
    await newNote(other.api, { title: 'Adjournment for someone else' });

    const find = async (q: string) =>
      (await a.api.get(`/v1/notes?q=${encodeURIComponent(q)}`)).body.items.map(
        (n: { id: string }) => n.id,
      );
    expect(await find('adjourn')).toEqual([title.id]);
    expect(await find('ADJOURNMENT APP')).toEqual([title.id]);
    expect(await find('witn')).toEqual([body.id]);
    expect(await find('extr')).toEqual([items.id]);
    expect(await find('7/12')).toEqual([items.id]);
    expect(await find('talathi extract')).toEqual([items.id]);
    expect(await find('सातबा')).toEqual([marathi.id]);
    expect(await find('उतारा')).toEqual([marathi.id]);
    expect(await find('गवाह')).toEqual([hindi.id]);
    expect(await find('बयान तारीख')).toEqual([hindi.id]);
    expect(await find('nothing-like-this')).toEqual([]);
    expect(await find("'&|!")).toEqual([]);

    // a ticked checklist edit is searchable at once
    const it2 = await a.api.get(`/v1/notes/${items.id}`);
    await a.api.patch(`/v1/notes/${items.id}`, {
      checklist: [{ id: 'c1', text: 'Mutation entry', done: true }],
      ifEditedAt: it2.body.editedAt,
    });
    expect(await find('mutat')).toEqual([items.id]);
    expect(await find('extr')).toEqual([]);

    // deleted notes are not found
    await a.api.del(`/v1/notes/${title.id}`);
    expect(await find('adjourn')).toEqual([]);
  });
});

// --- patch, conflicts, pin --------------------------------------------------------------------
describe('patch', () => {
  it('current ifEditedAt → OK and editedAt moves; stale → 409 NOTE_CONFLICT with the note', async () => {
    const a = await advocate();
    const note = await newNote(a.api);
    await new Promise((r) => setTimeout(r, 5));
    const ok = await a.api.patch(`/v1/notes/${note.id}`, {
      body: 'Second version',
      ifEditedAt: note.editedAt,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.body).toBe('Second version');
    expect(ok.body.editedAt).not.toBe(note.editedAt);

    // another device still holds the first editedAt
    const stale = await a.api.patch(`/v1/notes/${note.id}`, {
      body: 'Other device text',
      ifEditedAt: note.editedAt,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('NOTE_CONFLICT');
    expect(stale.body.error.message).not.toContain('Second version');
    expect(stale.body.error.details.note).toMatchObject({
      id: note.id,
      body: 'Second version',
      editedAt: ok.body.editedAt,
    });
    expect((await a.api.get(`/v1/notes/${note.id}`)).body.body).toBe('Second version');
  });

  it('content fields without ifEditedAt → 400', async () => {
    const a = await advocate();
    const note = await newNote(a.api);
    for (const patch of [
      { title: 'x' },
      { body: 'x' },
      { tag: 'court' },
      { caseId: null },
      { checklist: [] },
      { title: 'x', pinned: true },
    ]) {
      const res = await a.api.patch(`/v1/notes/${note.id}`, patch);
      expect(res.status, JSON.stringify(patch)).toBe(400);
      expect(paths(res)).toContain('ifEditedAt');
    }
    expect((await a.api.patch(`/v1/notes/${note.id}`, {})).status).toBe(400);
  });

  it('pin / unpin needs no ifEditedAt and leaves editedAt alone', async () => {
    const a = await advocate();
    const note = await newNote(a.api);
    await new Promise((r) => setTimeout(r, 5));
    const pin = await a.api.patch(`/v1/notes/${note.id}`, { pinned: true });
    expect(pin.status).toBe(200);
    expect(pin.body).toMatchObject({ pinned: true, editedAt: note.editedAt });
    const unpin = await a.api.patch(`/v1/notes/${note.id}`, { pinned: false });
    expect(unpin.body).toMatchObject({ pinned: false, editedAt: note.editedAt });
    // so the editor's ifEditedAt is still current after a pin on another device
    const edit = await a.api.patch(`/v1/notes/${note.id}`, {
      title: 'Still fine',
      ifEditedAt: note.editedAt,
    });
    expect(edit.status).toBe(200);
  });

  it('clearing everything is refused; caseId null clears the link', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const note = await newNote(a.api, { title: 'Only title', caseId });
    const empty = await a.api.patch(`/v1/notes/${note.id}`, {
      title: '',
      ifEditedAt: note.editedAt,
    });
    expect(paths(empty)).toContain('body');
    const cleared = await a.api.patch(`/v1/notes/${note.id}`, {
      caseId: null,
      ifEditedAt: note.editedAt,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.case).toBeNull();
  });
});

// --- case link --------------------------------------------------------------------------------
describe('case link', () => {
  it('hidden while the case is deleted, back on restore, cleared when the case is purged', async () => {
    const a = await advocate();
    const caseId = await newCase(a.api);
    const note = await newNote(a.api, { title: 'For the case', caseId });

    expect((await a.api.del(`/v1/cases/${caseId}`)).status).toBe(204);
    const hidden = await a.api.get(`/v1/notes/${note.id}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.case).toBeNull();
    expect((await a.api.get(`/v1/notes?caseId=${caseId}`)).body.items).toEqual([]);
    expect((await a.api.get('/v1/notes')).body.items).toHaveLength(1);

    expect((await a.api.post(`/v1/cases/${caseId}/restore`)).status).toBe(200);
    expect((await a.api.get(`/v1/notes/${note.id}`)).body.case).toMatchObject({ id: caseId });

    // the case purge hard-deletes the row: the FK clears the link, the note stays
    await db.deleteFrom('cases').where('id', '=', caseId).execute();
    const row = await db
      .selectFrom('notes')
      .select(['case_id', 'deleted_at'])
      .where('id', '=', note.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ case_id: null, deleted_at: null });
    expect((await a.api.get(`/v1/notes/${note.id}`)).body.case).toBeNull();
  });
});

// --- reminder ---------------------------------------------------------------------------------
describe('reminder', () => {
  it('creates a diary reminder with noteId and a note.reminder row; move; cancel', async () => {
    const a = await advocate();
    const note = await newNote(a.api, { title: 'Call client' });
    const at = inMinutes(120);
    const res = await a.api.post(`/v1/notes/${note.id}/reminder`, { at });
    expect(res.status).toBe(200);
    expect(res.body.reminderAt).toBe(new Date(at).toISOString());
    expect(res.body.editedAt).toBe(note.editedAt); // not a content edit

    const eventId = (await eventIdOf(note.id))!;
    const ev = await a.api.get(`/v1/diary/events/${eventId}`);
    expect(ev.body).toMatchObject({
      kind: 'reminder',
      title: 'Call client',
      noteId: note.id,
      note: null,
    });
    const istDay = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
    const t = new Date(at).getTime();
    const diary = await a.api.get(
      `/v1/diary?from=${istDay(t - 86_400_000)}&to=${istDay(t + 86_400_000)}`,
    );
    expect(JSON.stringify(diary.body)).toContain(`"noteId":"${note.id}"`);

    const reminders = await db
      .selectFrom('reminders')
      .select(['type', 'status', 'data'])
      .where('source_id', '=', eventId)
      .execute();
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({ type: 'note.reminder', status: 'pending' });
    expect(reminders[0]!.data).toMatchObject({ noteId: note.id, eventId });

    // move through the note
    const later = inMinutes(240);
    const moved = await a.api.post(`/v1/notes/${note.id}/reminder`, { at: later });
    expect(moved.body.reminderAt).toBe(new Date(later).toISOString());
    expect(await eventIdOf(note.id)).toBe(eventId);

    // move through the diary
    const diaryLater = inMinutes(300);
    await a.api.patch(`/v1/diary/events/${eventId}`, { startsAt: diaryLater });
    expect((await a.api.get(`/v1/notes/${note.id}`)).body.reminderAt).toBe(
      new Date(diaryLater).toISOString(),
    );

    // a title edit renames the diary entry
    const cur = (await a.api.get(`/v1/notes/${note.id}`)).body;
    await a.api.patch(`/v1/notes/${note.id}`, { title: 'Call Kale', ifEditedAt: cur.editedAt });
    expect((await a.api.get(`/v1/diary/events/${eventId}`)).body.title).toBe('Call Kale');

    // cancel through the note
    const off = await a.api.post(`/v1/notes/${note.id}/reminder`, { at: null });
    expect(off.body.reminderAt).toBeNull();
    expect((await a.api.get(`/v1/diary/events/${eventId}`)).status).toBe(404);
    const pending = await db
      .selectFrom('reminders')
      .select('id')
      .where('status', '=', 'pending')
      .execute();
    expect(pending).toEqual([]);
  });

  it('a diary delete clears reminderAt; a past time → 400', async () => {
    const a = await advocate();
    const note = await newNote(a.api);
    expect(
      paths(await a.api.post(`/v1/notes/${note.id}/reminder`, { at: inMinutes(-5) })),
    ).toContain('at');
    await a.api.post(`/v1/notes/${note.id}/reminder`, { at: inMinutes(60) });
    const eventId = (await eventIdOf(note.id))!;
    expect((await a.api.del(`/v1/diary/events/${eventId}`)).status).toBe(204);
    const after = await a.api.get(`/v1/notes/${note.id}`);
    expect(after.body.reminderAt).toBeNull();
    expect(await eventIdOf(note.id)).toBeNull();
  });

  it('the runner sends note.reminder with generic text, even with lock-screen details on', async () => {
    const a = await advocate();
    await a.api.put('/v1/notifications/prefs', { showDetailsOnLockScreen: true });
    const note = await newNote(a.api, { title: 'Secret strategy', body: 'Do not tell anyone' });
    await a.api.post(`/v1/notes/${note.id}/reminder`, { at: inMinutes(10) });
    await db
      .updateTable('reminders')
      .set({ fire_at: sql<Date>`now() - interval '1 minute'` })
      .execute();
    await runRemindersTick();

    const bell = await db
      .selectFrom('notifications')
      .select(['type', 'title', 'body', 'data'])
      .where('user_id', '=', a.id)
      .execute();
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ type: 'note.reminder', title: 'Note reminder', body: null });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({
      title: 'Note reminder',
      body: 'Open Advo360 to see your note.',
    });
    expect(pushes[0]!.data).toMatchObject({ type: 'note.reminder', noteId: note.id });
    expect(JSON.stringify([bell, pushes])).not.toMatch(/Secret strategy|Do not tell/);
  });
});

// --- voice ------------------------------------------------------------------------------------
describe('voice note', () => {
  it('attach, replace (old file released + quota back), remove; files rules', async () => {
    const a = await advocate();
    const b = await advocate('Other');
    const note = await newNote(a.api);
    const v1 = await voiceUpload(a.api);
    const before = await usage(a.id);

    const att = await a.api.put(`/v1/notes/${note.id}/voice`, {
      fileId: v1.fileId,
      ifEditedAt: note.editedAt,
    });
    expect(att.status).toBe(200);
    expect(att.body.voice).toEqual({
      fileId: v1.fileId,
      durationSec: 74,
      sizeBytes: v1.size,
      mime: 'audio/m4a',
    });
    expect(await isAttached(db, v1.fileId)).toBe(true);

    // DELETE /v1/files/:id of an attached voice → 409 FILE_IN_USE
    const del = await a.api.del(`/v1/files/${v1.fileId}`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('FILE_IN_USE');

    // the owner can play it; another advocate can't
    expect((await a.api.get(`/v1/files/${v1.fileId}/url`)).status).toBe(200);
    expect((await b.api.get(`/v1/files/${v1.fileId}/url`)).status).toBe(404);

    // stale ifEditedAt → 409
    const stale = await a.api.put(`/v1/notes/${note.id}/voice`, {
      fileId: null,
      ifEditedAt: note.editedAt,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('NOTE_CONFLICT');

    // replace
    const v2 = await voiceUpload(a.api);
    const rep = await a.api.put(`/v1/notes/${note.id}/voice`, {
      fileId: v2.fileId,
      ifEditedAt: att.body.editedAt,
    });
    expect(rep.status).toBe(200);
    expect(rep.body.voice.fileId).toBe(v2.fileId);
    const old = await db
      .selectFrom('files')
      .select('deleted_at')
      .where('id', '=', v1.fileId)
      .executeTakeFirstOrThrow();
    expect(old.deleted_at).not.toBeNull();
    expect(await isAttached(db, v1.fileId)).toBe(false);
    expect(await usage(a.id)).toBe(before + v2.size - v1.size);

    // the same file on a second note → 409 FILE_IN_USE
    const n2 = await newNote(a.api, { title: 'Second' });
    const twice = await a.api.put(`/v1/notes/${n2.id}/voice`, {
      fileId: v2.fileId,
      ifEditedAt: n2.editedAt,
    });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('FILE_IN_USE');

    // remove
    const off = await a.api.put(`/v1/notes/${note.id}/voice`, {
      fileId: null,
      ifEditedAt: rep.body.editedAt,
    });
    expect(off.body.voice).toBeNull();
    expect(await usage(a.id)).toBe(before - v1.size);
  });

  it('wrong purpose → 400; not yours → 404; unfinished upload → 409', async () => {
    const a = await advocate();
    const b = await advocate('Other');
    const note = await newNote(a.api);
    const put = (fileId: string) =>
      a.api.put(`/v1/notes/${note.id}/voice`, { fileId, ifEditedAt: note.editedAt });
    const doc = await voiceUpload(a.api, { purpose: 'document' });
    expect(paths(await put(doc.fileId))).toContain('fileId');
    const theirs = await voiceUpload(b.api);
    expect((await put(theirs.fileId)).status).toBe(404);
    const pending = await voiceUpload(a.api, { complete: false });
    const res = await put(pending.fileId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('UPLOAD_NOT_COMPLETE');
    expect((await put(ID)).status).toBe(404);
    expect(paths(await a.api.put(`/v1/notes/${note.id}/voice`, { fileId: null }))).toContain(
      'ifEditedAt',
    );
  });
});

// --- delete, restore, purge -------------------------------------------------------------------
describe('delete, restore, purge', () => {
  it('delete removes the reminder; listed in ?deleted=true; restore brings a future reminder back', async () => {
    const a = await advocate();
    const note = await newNote(a.api, { title: 'Keep me' });
    await a.api.post(`/v1/notes/${note.id}/reminder`, { at: inMinutes(120) });
    const eventId = (await eventIdOf(note.id))!;

    expect((await a.api.del(`/v1/notes/${note.id}`)).status).toBe(204);
    expect((await a.api.get(`/v1/notes/${note.id}`)).status).toBe(404);
    expect((await a.api.get('/v1/notes')).body.items).toEqual([]);
    expect((await a.api.get(`/v1/diary/events/${eventId}`)).status).toBe(404);
    const pending = await db
      .selectFrom('reminders')
      .select('id')
      .where('status', '=', 'pending')
      .execute();
    expect(pending).toEqual([]);

    const trash = await a.api.get('/v1/notes?deleted=true');
    expect(trash.body.items).toHaveLength(1);
    expect(trash.body.items[0]).toMatchObject({ id: note.id, reminderAt: null });
    expect(trash.body.items[0].deletedAt).not.toBeNull();

    const restored = await a.api.post(`/v1/notes/${note.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.deletedAt).toBeNull();
    expect(restored.body.reminderAt).not.toBeNull();
    const newEvent = (await eventIdOf(note.id))!;
    expect(newEvent).not.toBe(eventId);
    expect((await a.api.get(`/v1/diary/events/${newEvent}`)).body.noteId).toBe(note.id);
    const back = await db
      .selectFrom('reminders')
      .select(['type', 'status'])
      .where('source_id', '=', newEvent)
      .execute();
    expect(back).toEqual([{ type: 'note.reminder', status: 'pending' }]);
    expect((await a.api.get('/v1/notes?deleted=true')).body.items).toEqual([]);
  });

  it('a reminder whose time passed is not brought back', async () => {
    const a = await advocate();
    const note = await newNote(a.api);
    await a.api.post(`/v1/notes/${note.id}/reminder`, { at: inMinutes(60) });
    await a.api.del(`/v1/notes/${note.id}`);
    await db
      .updateTable('notes')
      .set({ reminder_at: sql<Date>`now() - interval '1 hour'` })
      .where('id', '=', note.id)
      .execute();
    const restored = await a.api.post(`/v1/notes/${note.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.reminderAt).toBeNull();
    expect(await eventIdOf(note.id)).toBeNull();
    expect(await db.selectFrom('diary_events').select('id').execute()).toEqual([]);
  });

  it('restore after 30 days → 404; restoring a live note → 404', async () => {
    const a = await advocate();
    const note = await newNote(a.api);
    expect((await a.api.post(`/v1/notes/${note.id}/restore`)).status).toBe(404);
    await a.api.del(`/v1/notes/${note.id}`);
    await db
      .updateTable('notes')
      .set({ deleted_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', note.id)
      .execute();
    expect((await a.api.post(`/v1/notes/${note.id}/restore`)).status).toBe(404);
    expect((await a.api.get('/v1/notes?deleted=true')).body.items).toEqual([]);
  });

  it('purge.notes: report mode deletes nothing; delete mode erases and releases the voice', async () => {
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.notes')!;
    expect(job.destructive).toBe(true);
    const a = await advocate();
    const old = await newNote(a.api, { title: 'Old' });
    const recent = await newNote(a.api, { title: 'Recent' });
    const live = await newNote(a.api, { title: 'Live' });
    const voice = await voiceUpload(a.api);
    await a.api.put(`/v1/notes/${old.id}/voice`, {
      fileId: voice.fileId,
      ifEditedAt: old.editedAt,
    });
    const before = await usage(a.id);
    await a.api.del(`/v1/notes/${old.id}`);
    await a.api.del(`/v1/notes/${recent.id}`);
    // a deleted (restorable) note still holds its voice
    expect(await isAttached(db, voice.fileId)).toBe(true);
    await db
      .updateTable('notes')
      .set({ deleted_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', old.id)
      .execute();

    expect(await job.run('report')).toEqual({ wouldDelete: 1 });
    expect(await db.selectFrom('notes').select('id').execute()).toHaveLength(3);
    expect(await usage(a.id)).toBe(before);

    expect(await job.run('delete')).toEqual({ deleted: 1, voiceFiles: 1 });
    const left = (await db.selectFrom('notes').select('id').execute()).map((r) => r.id).sort();
    expect(left).toEqual([recent.id, live.id].sort());
    const file = await db
      .selectFrom('files')
      .select('deleted_at')
      .where('id', '=', voice.fileId)
      .executeTakeFirstOrThrow();
    expect(file.deleted_at).not.toBeNull();
    expect(await usage(a.id)).toBe(before - voice.size);
  });
});

// --- logs -------------------------------------------------------------------------------------
describe('logs', () => {
  it('note text never reaches the logs (request logs, errors, conflicts)', async () => {
    const stream = (logger as unknown as Record<symbol, { write: (s: string) => boolean }>)[
      pino.symbols.streamSym
    ]!;
    const lines: string[] = [];
    const write = vi.spyOn(stream, 'write').mockImplementation((s: string) => {
      lines.push(String(s));
      return true;
    });
    const level = logger.level;
    logger.level = 'trace';
    try {
      const a = await advocate();
      const secret = 'ZebraSecretArgument';
      const note = await newNote(a.api, {
        title: `${secret} title`,
        body: `${secret} body`,
        checklist: [{ id: 'c1', text: `${secret} item`, done: false }],
      });
      await a.api.get(`/v1/notes?q=${secret}`);
      await a.api.patch(`/v1/notes/${note.id}`, {
        body: `${secret} v2`,
        ifEditedAt: note.editedAt,
      });
      // stale → 409 carrying the note
      await a.api.patch(`/v1/notes/${note.id}`, {
        body: `${secret} v3`,
        ifEditedAt: note.editedAt,
      });
      await a.api.post('/v1/notes', { title: `${secret}`, tag: 'nope' }); // 400
      await a.api.post(`/v1/notes/${note.id}/reminder`, { at: inMinutes(30) });
      await a.api.del(`/v1/notes/${note.id}`);
      expect(lines.length).toBeGreaterThan(5); // the request logger did log these requests
      expect(lines.join('\n')).not.toContain(secret);
    } finally {
      logger.level = level;
      write.mockRestore();
    }
  });
});

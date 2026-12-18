import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signedInAdmin } from '../../../tests/helpers/admin.js';
import { resetState } from '../../../tests/helpers/db.js';
import { call, person, responder, type Person } from '../../../tests/helpers/people.js';
import { getBytes, putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { PERIODIC_JOBS } from '../../jobs/jobs.js';
import { purgeAccounts } from '../../jobs/purge-accounts.js';
import { setPushProviderForTests } from '../../lib/providers/index.js';

/** Module 16b: files, voice, location, edit / delete, reports, purge. */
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
const as = (p: { token: string }) => call(app, p.token);
const asAdmin = (a: { accessToken: string }) => call(app, a.accessToken);
const advocate = (name: string) => responder(app, null, { name, available: false });

/** A consultation chat: client + advocate, and an outsider. */
async function scene() {
  const c = await person(app, 'client', 'Rahul');
  const a = await advocate('Adv Meera');
  const out = await person(app, 'client', 'Outsider');
  const r = await as(c).post('/v1/consultations', {
    advocateId: a.id,
    matterType: 'property',
    description: 'Boundary dispute with my neighbour about the wall.',
    preferredMode: 'call',
  });
  const ok = await as(a).post(`/v1/consultations/${r.body.id}/accept`, {
    startsAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
    durationMin: 30,
    mode: 'call',
  });
  return { c, a, out, threadId: ok.body.chatThreadId as string };
}

async function upload(p: Person, purpose = 'chat', mime = 'image/jpeg', durationSec?: number) {
  const bytes = Buffer.from(`bytes-${Math.random()}`);
  const t = await as(p).post('/v1/files/uploads', {
    purpose,
    mime,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...(durationSec !== undefined && { durationSec }),
  });
  expect(t.status, JSON.stringify(t.body)).toBe(201);
  expect((await putBytes(app, t.body.uploadUrl, t.body.headers, bytes)).ok).toBe(true);
  expect((await as(p).post(`/v1/files/${t.body.fileId}/complete`)).status).toBe(200);
  return { id: t.body.fileId as string, bytes };
}

let n = 0;
const send = (p: Person, threadId: string, body: object) =>
  as(p).post(`/v1/chats/${threadId}/messages`, { clientMsgId: `r-${++n}`, ...body });
async function sent(p: Person, threadId: string, body: object = { kind: 'text', body: 'Hello' }) {
  const r = await send(p, threadId, body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; [k: string]: unknown };
}
const url = (p: Person, fileId: string) => as(p).get(`/v1/files/${fileId}/url`);
const fileRow = (id: string) =>
  db.selectFrom('files').select(['deleted_at', 'owner_id']).where('id', '=', id).executeTakeFirst();
const messageRow = (id: string) =>
  db.selectFrom('messages').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const age = (id: string, minutes: number) =>
  db
    .updateTable('messages')
    .set({ created_at: sql<Date>`now() - make_interval(mins => ${minutes})` })
    .where('id', '=', id)
    .execute();
const first = async (p: Person, threadId: string) =>
  (await as(p).get(`/v1/chats/${threadId}/messages?limit=1`)).body.items[0];
const usedBytes = async (p: Person) =>
  Number(
    (
      await db
        .selectFrom('storage_usage')
        .select('bytes_used')
        .where('user_id', '=', p.id)
        .executeTakeFirstOrThrow()
    ).bytes_used,
  );

// --- kinds ----------------------------------------------------------------------------------------
describe('files, voice, location', () => {
  it('an image with a caption: the other member opens it, an outsider gets 404', async () => {
    const { c, a, out, threadId } = await scene();
    const f = await upload(c);
    const m = await sent(c, threadId, { kind: 'file', fileId: f.id, body: ' Wall photo ' });
    expect(m).toMatchObject({
      kind: 'file',
      body: 'Wall photo',
      file: { id: f.id, mime: 'image/jpeg', sizeBytes: f.bytes.length },
      location: null,
      durationSec: null,
    });
    expect((await messageRow(m.id)).body).not.toContain('Wall');
    const link = await url(a, f.id);
    expect(link.status).toBe(200);
    expect((await getBytes(app, link.body.url)).body.equals(f.bytes)).toBe(true);
    expect((await url(out, f.id)).status).toBe(404);
    // not sent yet = nobody else's
    expect((await url(a, (await upload(c)).id)).status).toBe(404);
  });

  it('previews: photo, document, voice, location', async () => {
    const { c, a, threadId } = await scene();
    const preview = async () => (await as(a).get('/v1/chats')).body.items[0].lastMessage.preview;
    await sent(c, threadId, { kind: 'file', fileId: (await upload(c)).id });
    expect(await preview()).toBe('Photo');
    await sent(c, threadId, {
      kind: 'file',
      fileId: (await upload(c, 'chat', 'application/pdf')).id,
    });
    expect(await preview()).toBe('Document');
    const v = await upload(c, 'chat_voice', 'audio/mp4', 12);
    const voice = await sent(c, threadId, { kind: 'voice', fileId: v.id });
    expect(voice).toMatchObject({ kind: 'voice', durationSec: 12, body: null, file: { id: v.id } });
    expect(await preview()).toBe('Voice message');
    expect((await url(a, v.id)).status).toBe(200);
    const loc = await sent(c, threadId, {
      kind: 'location',
      location: { lat: 18.52, lng: 73.86 },
    });
    expect(loc).toMatchObject({
      kind: 'location',
      body: null,
      location: { lat: 18.52, lng: 73.86 },
    });
    expect((await messageRow(loc.id)).body).not.toContain('18.52');
    expect(await preview()).toBe('Location');
    expect((await first(a, threadId)).location).toEqual({ lat: 18.52, lng: 73.86 });
  });

  it('only my own finished upload of the right purpose, and only once', async () => {
    const { c, a, threadId } = await scene();
    const mine = await upload(c);
    const voice = await upload(c, 'chat_voice', 'audio/mp4', 5);
    const status = async (p: Person, body: object) => {
      const r = await send(p, threadId, body);
      return [r.status, r.body.error?.code];
    };
    expect(await status(a, { kind: 'file', fileId: mine.id })).toEqual([404, 'NOT_FOUND']);
    expect(await status(c, { kind: 'file', fileId: ID })).toEqual([404, 'NOT_FOUND']);
    expect(await status(c, { kind: 'file', fileId: voice.id })).toEqual([400, 'VALIDATION_FAILED']);
    expect(await status(c, { kind: 'voice', fileId: mine.id })).toEqual([400, 'VALIDATION_FAILED']);
    expect(await status(c, { kind: 'file' })).toEqual([400, 'VALIDATION_FAILED']);
    expect(await status(c, { kind: 'file', fileId: mine.id, body: 'x'.repeat(1001) })).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(await status(c, { kind: 'location', location: { lat: 91, lng: 0 } })).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(await status(c, { kind: 'file', fileId: mine.id })).toEqual([201, undefined]);
    expect(await status(c, { kind: 'file', fileId: mine.id })).toEqual([422, 'FILE_ALREADY_USED']);
    expect((await as(c).del(`/v1/files/${mine.id}`)).status).toBe(409); // in use
  });

  it('chat_voice needs a duration of at most 10 minutes and an audio type', async () => {
    const { c } = await scene();
    const ask = (extra: object) =>
      as(c).post('/v1/files/uploads', {
        purpose: 'chat_voice',
        mime: 'audio/mp4',
        sizeBytes: 10,
        sha256: 'a'.repeat(64),
        durationSec: 10,
        ...extra,
      });
    expect((await ask({ durationSec: 601 })).status).toBe(400);
    expect((await ask({ durationSec: undefined })).status).toBe(400);
    expect((await ask({ mime: 'image/jpeg' })).status).toBe(400);
  });
});

// --- edit / delete -----------------------------------------------------------------------------------
describe('edit and delete', () => {
  it('401 and 404 for others', async () => {
    const { c, a, out, threadId } = await scene();
    const m = await sent(c, threadId);
    const path = `/v1/chats/${threadId}/messages/${m.id}`;
    expect((await request(app).patch(path).send({ body: 'x' })).status).toBe(401);
    expect((await request(app).delete(path)).status).toBe(401);
    expect((await request(app).post(`${path}/report`).send({ reason: 'spam' })).status).toBe(401);
    for (const p of [a, out]) {
      expect((await as(p).patch(path, { body: 'x' })).status).toBe(404);
      expect((await as(p).del(path)).status).toBe(404);
    }
    expect((await as(out).post(`${path}/report`, { reason: 'spam' })).status).toBe(404);
    const system = (await as(c).get(`/v1/chats/${threadId}/messages`)).body.items.at(-1);
    expect(system.kind).toBe('system');
    for (const p of [c, a]) {
      const sys = `/v1/chats/${threadId}/messages/${system.id}`;
      expect((await as(p).del(sys)).status).toBe(404);
      expect((await as(p).post(`${sys}/report`, { reason: 'spam' })).status).toBe(404);
    }
  });

  it('edits a text for 15 minutes', async () => {
    const { c, a, threadId } = await scene();
    const m = await sent(c, threadId);
    const path = `/v1/chats/${threadId}/messages/${m.id}`;
    const r = await as(c).patch(path, { body: 'Corrected' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: m.id, body: 'Corrected' });
    expect(r.body.editedAt).not.toBeNull();
    expect((await first(a, threadId)).body).toBe('Corrected');
    expect((await messageRow(m.id)).body).not.toContain('Corrected');
    expect((await as(c).patch(path, { body: ' ' })).status).toBe(400);
    await age(m.id, 16);
    const late = await as(c).patch(path, { body: 'Too late' });
    expect([late.status, late.body.error.code]).toEqual([422, 'MESSAGE_EDIT_EXPIRED']);

    const photo = await sent(c, threadId, { kind: 'file', fileId: (await upload(c)).id });
    const no = await as(c).patch(`/v1/chats/${threadId}/messages/${photo.id}`, { body: 'x' });
    expect([no.status, no.body.error.code]).toEqual([422, 'MESSAGE_NOT_EDITABLE']);

    const m2 = await sent(c, threadId);
    await db.insertInto('blocks').values({ blocker_id: a.id, blocked_id: c.id }).execute();
    const blocked = await as(c).patch(`/v1/chats/${threadId}/messages/${m2.id}`, { body: 'x' });
    expect([blocked.status, blocked.body.error.code]).toEqual([409, 'CHAT_READ_ONLY']);
  });

  it('deletes for everyone within an hour: text, file and quota go; unread drops', async () => {
    const { c, a, threadId } = await scene();
    const f = await upload(c);
    expect(await usedBytes(c)).toBe(f.bytes.length);
    const m = await sent(c, threadId, { kind: 'file', fileId: f.id, body: 'Private' });
    expect((await as(a).get('/v1/me')).body.counts.unreadChat).toBe(1);
    const path = `/v1/chats/${threadId}/messages/${m.id}`;
    expect((await as(c).del(path)).status).toBe(204);
    expect((await as(c).del(path)).status).toBe(204); // again: fine
    for (const p of [c, a]) {
      expect(await first(p, threadId)).toMatchObject({
        id: m.id,
        body: null,
        file: null,
        deletedReason: 'sender',
      });
    }
    expect(await messageRow(m.id)).toMatchObject({ body: null, file_id: null });
    expect((await fileRow(f.id))!.deleted_at).not.toBeNull();
    expect((await url(a, f.id)).status).toBe(404);
    expect(await usedBytes(c)).toBe(0);
    expect((await as(a).get('/v1/me')).body.counts.unreadChat).toBe(0);
    expect((await as(a).get('/v1/chats')).body.items[0].lastMessage.preview).toBe(
      'This message was deleted',
    );
    expect((await as(c).patch(path, { body: 'x' })).status).toBe(404);

    const old = await sent(c, threadId);
    await age(old.id, 61);
    const late = await as(c).del(`/v1/chats/${threadId}/messages/${old.id}`);
    expect([late.status, late.body.error.code]).toEqual([422, 'MESSAGE_DELETE_EXPIRED']);
  });
});

// --- reports -----------------------------------------------------------------------------------------
describe('reports', () => {
  const report = (p: Person, threadId: string, id: string, body: object = { reason: 'abuse' }) =>
    as(p).post(`/v1/chats/${threadId}/messages/${id}/report`, body);
  const audits = async (action: string) =>
    db
      .selectFrom('audit_logs')
      .select(['actor_id', 'target_id', 'meta'])
      .where('action', '=', action)
      .execute();

  it('a report alerts moderators and supers (generic text, no message content), once', async () => {
    const { c, a, threadId } = await scene();
    const mod = await signedInAdmin(app, ['moderator']);
    const sup = await signedInAdmin(app, ['super'], 'Sup');
    const ver = await signedInAdmin(app, ['verifier'], 'Ver');
    const m = await sent(a, threadId, { kind: 'text', body: 'Secret abusive words' });
    const r = await report(c, threadId, m.id, { reason: 'abuse', note: 'Rude note' });
    expect(r.status).toBe(201);
    expect((await report(c, threadId, m.id)).status).toBe(200);
    for (const who of [mod, sup]) {
      const bell = await asAdmin(who).get('/v1/admin/notifications');
      const mine = bell.body.items.filter((i: { type: string }) => i.type === 'content.reported');
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ title: 'Content reported', body: null });
      const text = JSON.stringify(bell.body);
      expect(text).not.toContain('Secret');
      expect(text).not.toContain('Rude note');
    }
    const vb = await asAdmin(ver).get('/v1/admin/notifications');
    expect(JSON.stringify(vb.body)).not.toContain('content.reported');
  });

  it('the moderator sees only the reported message; the view is audited; dismiss clears the copy', async () => {
    const { c, a, threadId } = await scene();
    const mod = await signedInAdmin(app, ['moderator']);
    await sent(a, threadId, { kind: 'text', body: 'PRIVATE before' });
    const m = await sent(a, threadId, { kind: 'text', body: 'Bad words' });
    await sent(c, threadId, { kind: 'text', body: 'PRIVATE after' });

    const own = await report(a, threadId, m.id);
    expect([own.status, own.body.error.code]).toEqual([422, 'CANNOT_REPORT_OWN']);
    expect((await report(c, threadId, m.id, { reason: 'nope' })).status).toBe(400);
    const r = await report(c, threadId, m.id, { reason: 'abuse', note: 'Please check' });
    expect(r.status).toBe(201);
    const again = await report(c, threadId, m.id, { reason: 'spam' });
    expect([again.status, again.body.reportId]).toEqual([200, r.body.reportId]);

    const list = await asAdmin(mod).get('/v1/admin/reports?targetType=message');
    expect(list.body.items).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain('Bad words');

    const id = r.body.reportId as string;
    const view = await asAdmin(mod).get(`/v1/admin/reports/${id}`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({
      id,
      reason: 'abuse',
      note: 'Please check',
      status: 'open',
      reporter: { id: c.id, name: 'Rahul' },
      message: {
        id: m.id,
        chatKind: 'consultation',
        kind: 'text',
        body: 'Bad words',
        sender: { id: a.id, role: 'advocate' },
      },
    });
    expect(JSON.stringify(view.body)).not.toContain('PRIVATE');
    const [seen] = await audits('report.view');
    expect(seen).toMatchObject({ actor_id: mod.id, target_id: id });
    expect(JSON.stringify(seen)).not.toContain('Bad words');

    const done = await asAdmin(mod).post(`/v1/admin/reports/${id}/resolve`, { action: 'dismiss' });
    expect(done.body).toMatchObject({ status: 'dismissed', message: { body: null } });
    expect((await first(c, threadId)).body).toBe('PRIVATE after');
    expect((await messageRow(m.id)).deleted_at).toBeNull();
    const twice = await asAdmin(mod).post(`/v1/admin/reports/${id}/resolve`, { action: 'remove' });
    expect([twice.status, twice.body.error.code]).toEqual([409, 'REPORT_ALREADY_RESOLVED']);
    expect(await audits('report.dismiss')).toHaveLength(1);
  });

  it('editing or deleting does not change what was reported; the file stays until the decision', async () => {
    const { c, a, threadId } = await scene();
    const mod = await signedInAdmin(app, ['super']);
    const m = await sent(a, threadId, { kind: 'text', body: 'Threat' });
    const r1 = await report(c, threadId, m.id);
    await as(a).patch(`/v1/chats/${threadId}/messages/${m.id}`, { body: 'Innocent' });
    const view = (id: string) => asAdmin(mod).get(`/v1/admin/reports/${id}`);
    expect((await view(r1.body.reportId)).body.message.body).toBe('Threat');

    const f = await upload(a);
    const photo = await sent(a, threadId, { kind: 'file', fileId: f.id });
    const r2 = await report(c, threadId, photo.id);
    expect((await as(a).del(`/v1/chats/${threadId}/messages/${photo.id}`)).status).toBe(204);
    expect((await url(c, f.id)).status).toBe(404);
    expect((await fileRow(f.id))!.deleted_at).toBeNull();
    const seen = (await view(r2.body.reportId)).body.message;
    expect((await getBytes(app, seen.file.url)).body.equals(f.bytes)).toBe(true);
    expect(seen.deletedAt).not.toBeNull();
    await asAdmin(mod).post(`/v1/admin/reports/${r2.body.reportId}/resolve`, { action: 'remove' });
    expect((await fileRow(f.id))!.deleted_at).not.toBeNull();
  });

  it('remove: gone for everyone, marked as removed by a moderator; all its reports close', async () => {
    const [a, b] = [await advocate('A'), await advocate('B')];
    const mod = await signedInAdmin(app, ['moderator']);
    const t = await as(a).post('/v1/chats', { memberIds: [b.id] });
    const m = await sent(a, t.body.id, { kind: 'text', body: 'Spam' });
    const r = await report(b, t.body.id, m.id, { reason: 'spam' });
    const done = await asAdmin(mod).post(`/v1/admin/reports/${r.body.reportId}/resolve`, {
      action: 'remove',
      note: 'Spam link',
    });
    expect(done.body).toMatchObject({ status: 'actioned', resolution: 'Spam link' });
    for (const p of [a, b]) {
      expect(await first(p, t.body.id)).toMatchObject({ body: null, deletedReason: 'moderator' });
    }
    expect((await asAdmin(mod).get('/v1/admin/reports')).body.items).toEqual([]);
    expect(await audits('report.remove')).toHaveLength(1);
  });

  it('admin routes: verifier 403, app users 401, SOS reports are not listed here', async () => {
    const { c, threadId } = await scene();
    const verifier = await signedInAdmin(app, ['verifier']);
    const mod = await signedInAdmin(app, ['moderator']);
    for (const [method, path] of [
      ['get', '/v1/admin/reports'],
      ['get', `/v1/admin/reports/${ID}`],
      ['post', `/v1/admin/reports/${ID}/resolve`],
    ] as const) {
      const go = (token: string) => call(app, token)[method](path, { action: 'dismiss' });
      expect((await request(app)[method](path)).status).toBe(401);
      expect((await go(verifier.accessToken)).status).toBe(403);
      expect((await go(c.token)).status).toBe(401);
    }
    expect((await asAdmin(mod).get(`/v1/admin/reports/${ID}`)).status).toBe(404);
    expect((await asAdmin(mod).get(`/v1/chats/${threadId}/messages`)).status).toBe(401);
    const sos = await db
      .insertInto('reports')
      .values({ reporter_id: c.id, target_type: 'sos', target_id: ID, reason: 'false_alert' })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect((await asAdmin(mod).get('/v1/admin/reports')).body.items).toEqual([]);
    expect((await asAdmin(mod).get(`/v1/admin/reports/${sos.id}`)).status).toBe(404);
  });

  it('the account is purged while its message is under review: the moderator still sees it', async () => {
    const { c, a, threadId } = await scene();
    const mod = await signedInAdmin(app, ['moderator']);
    const f = await upload(a);
    const m = await sent(a, threadId, { kind: 'file', fileId: f.id, body: 'Threat' });
    const other = await upload(a);
    const r = await report(c, threadId, m.id);
    await db
      .updateTable('users')
      .set({ deletion_requested_at: sql<Date>`now() - interval '31 days'` })
      .where('id', '=', a.id)
      .execute();
    expect(await purgeAccounts()).toEqual({ purged: 1, failed: 0 });
    expect(await messageRow(m.id)).toMatchObject({ body: null, file_id: null, sender_id: null });
    expect(await fileRow(f.id)).toMatchObject({ deleted_at: null, owner_id: null });
    expect((await fileRow(other.id))!.deleted_at).not.toBeNull();
    const view = await asAdmin(mod).get(`/v1/admin/reports/${r.body.reportId}`);
    expect(view.body.message).toMatchObject({ body: 'Threat', sender: null });
    expect(view.body.message.file).not.toBeNull();
    await asAdmin(mod).post(`/v1/admin/reports/${r.body.reportId}/resolve`, { action: 'remove' });
    expect((await fileRow(f.id))!.deleted_at).not.toBeNull();
  });
});

// --- purge.chat -----------------------------------------------------------------------------------------
describe('purge.chat', () => {
  it('report mode counts and deletes nothing; delete mode cleans up', async () => {
    const { c, threadId } = await scene();
    const job = PERIODIC_JOBS.find((j) => j.name === 'purge.chat')!;
    expect(job.destructive).toBe(true);
    const unused = await upload(c);
    const fresh = await upload(c);
    const used = await upload(c);
    await sent(c, threadId, { kind: 'file', fileId: used.id });
    await db
      .updateTable('files')
      .set({ completed_at: sql<Date>`now() - interval '8 days'` })
      .where('id', 'in', [unused.id, used.id])
      .execute();
    const empty = await db
      .insertInto('chat_threads')
      .values({ kind: 'consultation', pair_key: 'x:y' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const left = await db
      .insertInto('messages')
      .values({ thread_id: threadId, kind: 'text', body: 'left over', sender_id: null })
      .returning('id')
      .executeTakeFirstOrThrow();

    expect(await job.run('report')).toEqual({
      wouldDeleteThreads: 1,
      wouldEraseMessages: 1,
      wouldDeleteFiles: 1,
    });
    expect((await fileRow(unused.id))!.deleted_at).toBeNull();
    expect((await messageRow(left.id)).body).toBe('left over');

    expect(await job.run('delete')).toEqual({
      deletedThreads: 1,
      erasedMessages: 1,
      deletedFiles: 1,
    });
    expect((await fileRow(unused.id))!.deleted_at).not.toBeNull();
    expect((await fileRow(fresh.id))!.deleted_at).toBeNull();
    expect((await fileRow(used.id))!.deleted_at).toBeNull();
    expect((await messageRow(left.id)).body).toBeNull();
    const threads = await db.selectFrom('chat_threads').select('id').execute();
    expect(threads.map((t) => t.id)).toEqual([threadId]);
    expect(threads.some((t) => t.id === empty.id)).toBe(false);
  });
});

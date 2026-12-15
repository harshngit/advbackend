import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, signUpWithGoogle, testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { getBytes, putBytes } from '../../../tests/helpers/storage.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { runFileCleanup } from '../files/files.cleanup.js';
import { isAttached } from '../files/files.repo.js';
import { kindFromMime } from './documents.service.js';

const app = createApp();

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const PDF = 'application/pdf';
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const paths = (res: request.Response): string[] =>
  (res.body.error?.details?.fields ?? []).map((f: { path: string }) => f.path);

async function advocate() {
  const r = await signUpWithGoogle(app, { role: 'advocate' });
  return { id: r.user.id, token: r.accessToken };
}

let phoneSeq = 0;
async function client() {
  phoneSeq += 1;
  const res = await request(app)
    .post('/v1/auth/signup')
    .send({
      fullName: 'Client User',
      email: `client-${randomUUID()}@example.com`,
      phone: `97${String(20_000_000 + phoneSeq * 7919).slice(0, 8)}`,
      password: 'correct horse battery',
      role: 'client',
      device: testDevice(),
    });
  if (res.status !== 201) throw new Error(`signup ${res.status}: ${JSON.stringify(res.body)}`);
  return { id: res.body.user.id as string, token: res.body.accessToken as string };
}

/** Module 2 upload flow; `complete: false` stops after the PUT. */
async function upload(
  token: string,
  options: { purpose?: string; mime?: string; complete?: boolean } = {},
) {
  const bytes = Buffer.from(`%PDF-1.4 test ${randomUUID()}`);
  const res = await request(app)
    .post('/v1/files/uploads')
    .set(bearer(token))
    .send({
      purpose: options.purpose ?? 'document',
      mime: options.mime ?? PDF,
      sizeBytes: bytes.length,
      sha256: sha256(bytes),
    });
  if (res.status !== 201) throw new Error(`uploads ${res.status}: ${JSON.stringify(res.body)}`);
  const put = await putBytes(app, res.body.uploadUrl, res.body.headers, bytes);
  if (!put.ok) throw new Error(`PUT ${put.status}`);
  if (options.complete !== false) {
    const done = await request(app)
      .post(`/v1/files/${res.body.fileId}/complete`)
      .set(bearer(token));
    if (done.status !== 200) throw new Error(`complete ${done.status}`);
  }
  return { fileId: res.body.fileId as string, size: bytes.length, bytes };
}

async function newCase(token: string) {
  const res = await request(app)
    .post('/v1/cases')
    .set(bearer(token))
    .send({ title: 'Deshpande v. Kale', type: 'civil' });
  return res.body.id as string;
}

const post = (token: string, body: object, headers: Record<string, string> = {}) =>
  request(app)
    .post('/v1/documents')
    .set({ ...bearer(token), ...headers })
    .send(body);
const list = (token: string, q = '') => request(app).get(`/v1/documents${q}`).set(bearer(token));
const patch = (token: string, id: string, body: object) =>
  request(app).patch(`/v1/documents/${id}`).set(bearer(token)).send(body);
const del = (token: string, id: string) =>
  request(app).delete(`/v1/documents/${id}`).set(bearer(token));
const fileUrl = (token: string, fileId: string) =>
  request(app).get(`/v1/files/${fileId}/url`).set(bearer(token));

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

describe('auth, role, ownership', () => {
  it('401 without a token; client → 403 on every route', async () => {
    const id = randomUUID();
    expect((await request(app).get('/v1/documents')).status).toBe(401);
    expect((await request(app).post('/v1/documents').send({})).status).toBe(401);
    expect((await request(app).patch(`/v1/documents/${id}`).send({})).status).toBe(401);
    expect((await request(app).delete(`/v1/documents/${id}`)).status).toBe(401);

    const c = await client();
    for (const res of [
      await list(c.token),
      await post(c.token, {}),
      await patch(c.token, id, { name: 'x' }),
      await del(c.token, id),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it("another advocate's document, file or case → 404", async () => {
    const owner = await advocate();
    const other = await advocate();
    const { fileId } = await upload(owner.token);
    const caseId = await newCase(owner.token);
    const doc = (await post(owner.token, { fileId, caseId, name: 'Plaint.pdf' })).body;

    expect((await patch(other.token, doc.id, { name: 'x' })).status).toBe(404);
    expect((await del(other.token, doc.id)).status).toBe(404);
    expect((await list(other.token)).body.items).toEqual([]);
    expect((await fileUrl(other.token, fileId)).status).toBe(404);

    const otherFile = await upload(other.token);
    const foreignCase = await post(other.token, {
      fileId: otherFile.fileId,
      caseId,
      name: 'x',
    });
    expect(foreignCase.status).toBe(404);
    const foreignFile = await post(other.token, { fileId, name: 'x' });
    expect(foreignFile.status).toBe(404);
  });
});

describe('vault', () => {
  it('add → list with folders + storage → download → delete gives the space back', async () => {
    const a = await advocate();
    const caseId = await newCase(a.token);
    const { fileId, size, bytes } = await upload(a.token);
    expect(await usage(a.id)).toBe(size);

    const created = await post(a.token, {
      fileId,
      caseId,
      name: ' Plaint  .pdf ',
      folder: 'Pleadings',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      fileId,
      caseId,
      name: 'Plaint .pdf',
      kind: 'pdf',
      folder: 'Pleadings',
      access: 'private',
      pages: null,
      sizeBytes: size,
      mime: PDF,
      scanStatus: 'pending',
    });

    const body = (await list(a.token, `?caseId=${caseId}`)).body;
    expect(body.items).toHaveLength(1);
    expect(body.folders).toEqual({ Pleadings: 1, Orders: 0, Evidence: 0, Receipts: 0, Other: 0 });
    expect(body.storage).toEqual({ usedBytes: size, quotaBytes: 5 * 1024 ** 3 });
    expect(
      (await request(app).get(`/v1/cases/${caseId}`).set(bearer(a.token))).body.documentCount,
    ).toBe(1);

    const link = await fileUrl(a.token, fileId);
    expect(link.status).toBe(200);
    const download = await getBytes(app, link.body.url);
    expect(download.status).toBe(200);
    expect(download.body.equals(bytes)).toBe(true);

    // The file is attached: it can't be deleted on its own.
    const direct = await request(app).delete(`/v1/files/${fileId}`).set(bearer(a.token));
    expect(direct.status).toBe(409);
    expect(direct.body.error.code).toBe('FILE_IN_USE');

    expect((await del(a.token, created.body.id)).status).toBe(204);
    expect(await usage(a.id)).toBe(0);
    expect((await fileUrl(a.token, fileId)).status).toBe(404);
    expect((await list(a.token)).body.items).toEqual([]);
    expect((await del(a.token, created.body.id)).status).toBe(404);

    // The hourly cleanup can now remove the file row (no RESTRICT reference left).
    const report = await runFileCleanup();
    expect(report.softDeleted).toEqual({ removed: 1, failed: 0 });
    expect(await db.selectFrom('files').select('id').where('id', '=', fileId).execute()).toEqual(
      [],
    );
  });

  it('filters by folder and access; newest first; pages with a cursor', async () => {
    const a = await advocate();
    const caseId = await newCase(a.token);
    const ids: string[] = [];
    for (const folder of ['Orders', 'Orders', 'Evidence']) {
      const { fileId } = await upload(a.token);
      ids.push((await post(a.token, { fileId, caseId, name: 'Doc', folder })).body.id);
    }
    const orders = (await list(a.token, '?folder=Orders')).body;
    expect(orders.items.map((d: { id: string }) => d.id)).toEqual([ids[1], ids[0]]);
    expect(orders.folders).toMatchObject({ Orders: 2, Evidence: 1 });

    const p1 = (await list(a.token, '?limit=2')).body;
    expect(p1.items.map((d: { id: string }) => d.id)).toEqual([ids[2], ids[1]]);
    const p2 = (await list(a.token, `?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`)).body;
    expect(p2.items.map((d: { id: string }) => d.id)).toEqual([ids[0]]);
    expect(p2.nextCursor).toBeNull();
  });

  it('wrong purpose, unfinished upload, file in use, client access without a case', async () => {
    const a = await advocate();
    const avatar = await upload(a.token, { purpose: 'avatar', mime: 'image/jpeg' });
    const wrong = await post(a.token, { fileId: avatar.fileId, name: 'x' });
    expect(wrong.status).toBe(400);
    expect(paths(wrong)).toEqual(['fileId']);

    const unfinished = await upload(a.token, { complete: false });
    const pending = await post(a.token, { fileId: unfinished.fileId, name: 'x' });
    expect(pending.status).toBe(409);
    expect(pending.body.error.code).toBe('UPLOAD_NOT_COMPLETE');

    const { fileId } = await upload(a.token);
    const noCase = await post(a.token, { fileId, name: 'x', access: 'client' });
    expect(noCase.status).toBe(422);
    expect(noCase.body.error.code).toBe('DOCUMENT_NEEDS_CASE');

    expect((await post(a.token, { fileId, name: 'x' })).status).toBe(201);
    const reused = await post(a.token, { fileId, name: 'again' });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('FILE_IN_USE');

    const bad = await post(a.token, { fileId: 'nope', name: '', folder: 'Misc', extra: 1 });
    expect(bad.status).toBe(400);
    expect(paths(bad)).toEqual(expect.arrayContaining(['fileId', 'name', 'folder', 'extra']));
  });

  it('PATCH renames / moves; access to or from client is audited; unlinking a client doc → 422', async () => {
    const a = await advocate();
    const caseId = await newCase(a.token);
    const { fileId } = await upload(a.token);
    const doc = (await post(a.token, { fileId, name: 'Order' })).body;

    const moved = await patch(a.token, doc.id, { name: 'Order 12 Dec', folder: 'Orders', caseId });
    expect(moved.body).toMatchObject({ name: 'Order 12 Dec', folder: 'Orders', caseId });
    await patch(a.token, doc.id, { access: 'evidence' });
    await patch(a.token, doc.id, { access: 'client' });
    const unlink = await patch(a.token, doc.id, { caseId: null });
    expect(unlink.status).toBe(422);
    await patch(a.token, doc.id, { access: 'private' });
    expect((await patch(a.token, doc.id, {})).status).toBe(400);

    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'meta'])
      .where('target_id', '=', doc.id)
      .orderBy('created_at')
      .execute();
    expect(audit.map((r) => r.meta)).toEqual([
      { before: 'evidence', after: 'client' },
      { before: 'client', after: 'private' },
    ]);
    expect(audit.every((r) => r.action === 'document.access_change')).toBe(true);
  });

  it('Idempotency-Key replays the first document', async () => {
    const a = await advocate();
    const { fileId } = await upload(a.token);
    const key = randomUUID();
    const first = await post(a.token, { fileId, name: 'x' }, { 'Idempotency-Key': key });
    const again = await post(a.token, { fileId, name: 'x' }, { 'Idempotency-Key': key });
    expect(first.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
  });
});

describe('file access resolver: documents shared with a client', () => {
  /** Links the client to the case directly (no API links clients yet, by decision). */
  async function setup(access: 'client' | 'private') {
    const a = await advocate();
    const c = await client();
    const caseId = await newCase(a.token);
    await db.updateTable('cases').set({ client_user_id: c.id }).where('id', '=', caseId).execute();
    const { fileId } = await upload(a.token);
    await post(a.token, { fileId, caseId, name: 'Order', access });
    return { a, c, caseId, fileId };
  }

  it('the linked client may download a client document of a shared, live case', async () => {
    const { c, caseId, fileId } = await setup('client');
    expect((await fileUrl(c.token, fileId)).status).toBe(200);

    await db
      .updateTable('cases')
      .set({ shared_with_client: false })
      .where('id', '=', caseId)
      .execute();
    expect((await fileUrl(c.token, fileId)).status).toBe(404);

    await db
      .updateTable('cases')
      .set({ shared_with_client: true, deleted_at: new Date() })
      .where('id', '=', caseId)
      .execute();
    expect((await fileUrl(c.token, fileId)).status).toBe(404);
  });

  it('private documents and other clients → 404', async () => {
    const { c, fileId } = await setup('private');
    expect((await fileUrl(c.token, fileId)).status).toBe(404);
    const shared = await setup('client');
    const stranger = await client();
    expect((await fileUrl(stranger.token, shared.fileId)).status).toBe(404);
  });
});

describe('helpers', () => {
  it('isAttached ignores soft-deleted document rows', async () => {
    const a = await advocate();
    const { fileId, size } = await upload(a.token);
    await db
      .insertInto('documents')
      .values({
        owner_id: a.id,
        file_id: fileId,
        name: 'old',
        kind: 'pdf',
        size_bytes: size,
        deleted_at: new Date(),
      })
      .execute();
    expect(await isAttached(db, fileId)).toBe(false);
  });

  it('kindFromMime', () => {
    expect(kindFromMime(PDF)).toBe('pdf');
    expect(kindFromMime('image/png')).toBe('img');
    expect(
      kindFromMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
    ).toBe('docx');
    expect(kindFromMime('audio/mp4')).toBe('audio');
    expect(kindFromMime('video/mp4')).toBe('video');
    expect(kindFromMime('text/plain')).toBe('other');
  });
});

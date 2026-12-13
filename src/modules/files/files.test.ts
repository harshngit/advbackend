import { createHash, randomUUID } from 'node:crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { bearer, signUpWithGoogle, testDevice } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import { TEST_S3 } from '../../../tests/test-env.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import { headObject, s3Client } from '../../lib/s3.js';
import { refreshAuthState } from '../auth/auth.cache.js';
import { runFileCleanup } from './files.cleanup.js';

const app = createApp();
const FIVE_GB = 5_368_709_120;
const s3Available = inject('s3Available');
const withS3 = describe.skipIf(!s3Available);

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const bytesOf = (text: string) => Buffer.from(text);

interface Ticket {
  fileId: string;
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
}

function requestUpload(token: string, body: Record<string, unknown>, key?: string) {
  const req = request(app).post('/v1/files/uploads').set(bearer(token));
  if (key) req.set('Idempotency-Key', key);
  return req.send(body);
}

function uploadBody(bytes: Buffer, purpose = 'document', mime = 'application/pdf', extra = {}) {
  return { purpose, mime, sizeBytes: bytes.length, sha256: sha256(bytes), ...extra };
}

/** PUT to S3 like the app does: only the returned headers (fetch sets Content-Length itself). */
async function putToS3(
  ticket: Ticket,
  bytes: Buffer,
  headerOverrides: Record<string, string> = {},
) {
  const headers = { ...ticket.headers, ...headerOverrides };
  delete headers['Content-Length'];
  return fetch(ticket.uploadUrl, { method: 'PUT', body: bytes, headers });
}

const complete = (token: string, fileId: string) =>
  request(app).post(`/v1/files/${fileId}/complete`).set(bearer(token));
const downloadUrl = (token: string, fileId: string) =>
  request(app).get(`/v1/files/${fileId}/url`).set(bearer(token));
const deleteFile = (token: string, fileId: string) =>
  request(app).delete(`/v1/files/${fileId}`).set(bearer(token));

/** Full flow: request → PUT → complete. Returns the file id. */
async function uploadFile(
  token: string,
  bytes: Buffer,
  purpose = 'document',
  mime = 'application/pdf',
  extra = {},
): Promise<string> {
  const res = await requestUpload(token, uploadBody(bytes, purpose, mime, extra));
  if (res.status !== 201) throw new Error(`uploads ${res.status}: ${JSON.stringify(res.body)}`);
  const put = await putToS3(res.body as Ticket, bytes);
  if (!put.ok) throw new Error(`PUT ${put.status}: ${await put.text()}`);
  const done = await complete(token, res.body.fileId);
  if (done.status !== 200) throw new Error(`complete ${done.status}: ${JSON.stringify(done.body)}`);
  return res.body.fileId as string;
}

async function signUpClient(n = 1) {
  const res = await request(app)
    .post('/v1/auth/signup')
    .send({
      fullName: `Client ${n}`,
      email: `files-client${n}@example.com`,
      phone: `98220412${String(n).padStart(2, '0')}`,
      password: 'correct horse battery',
      role: 'client',
      device: testDevice(),
    });
  if (res.status !== 201) throw new Error(`signup ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as { accessToken: string; user: { id: string } };
}

const advocate = () => signUpWithGoogle(app, { role: 'advocate' });

async function makePremium(userId: string) {
  await db
    .insertInto('subscriptions')
    .values({
      user_id: userId,
      product_id: 'premium_monthly',
      store: 'play',
      original_txn_id: randomUUID(),
      status: 'active',
      current_period_end: new Date(Date.now() + 86_400_000),
    })
    .execute();
}

async function setBytesUsed(userId: string, bytes: number) {
  await db
    .updateTable('storage_usage')
    .set({ bytes_used: bytes })
    .where('user_id', '=', userId)
    .execute();
}

async function bytesUsed(userId: string): Promise<number> {
  const row = await db
    .selectFrom('storage_usage')
    .select('bytes_used')
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();
  return Number(row.bytes_used);
}

const fileRow = (id: string) =>
  db.selectFrom('files').selectAll().where('id', '=', id).executeTakeFirst();

// ---------------------------------------------------------------------------

describe('auth', () => {
  it('401 without a token on every files route', async () => {
    const id = randomUUID();
    const responses = await Promise.all([
      request(app)
        .post('/v1/files/uploads')
        .send(uploadBody(bytesOf('x'))),
      request(app).post(`/v1/files/${id}/complete`),
      request(app).get(`/v1/files/${id}/url`),
      request(app).delete(`/v1/files/${id}`),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('403 ACCOUNT_SUSPENDED for a suspended account', async () => {
    const { accessToken, user } = await advocate();
    await db.updateTable('users').set({ status: 'suspended' }).where('id', '=', user.id).execute();
    await refreshAuthState(user.id);
    const res = await requestUpload(accessToken, uploadBody(bytesOf('x')));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });
});

describe('POST /v1/files/uploads: validation and rules', () => {
  const fieldPaths = (res: request.Response) =>
    (res.body.error.details.fields as { path: string }[]).map((f) => f.path);

  it('400 for malformed bodies, naming the field', async () => {
    const { accessToken } = await advocate();
    const good = uploadBody(bytesOf('hello'));
    const cases: [Record<string, unknown>, string][] = [
      [{ ...good, purpose: 'selfie' }, 'purpose'],
      [{ ...good, mime: 'not a mime' }, 'mime'],
      [{ ...good, sizeBytes: 0 }, 'sizeBytes'],
      [{ ...good, sizeBytes: 1.5 }, 'sizeBytes'],
      [{ ...good, sha256: 'abc' }, 'sha256'],
      [{ ...good, fileName: 'x.pdf' }, ''],
    ];
    for (const [body, path] of cases) {
      const res = await requestUpload(accessToken, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(fieldPaths(res)).toContain(path);
    }
  });

  it('400 for a MIME type the purpose does not allow, and for a file over its limit', async () => {
    const { accessToken } = await advocate();
    const gif = await requestUpload(accessToken, {
      ...uploadBody(bytesOf('x'), 'avatar'),
      mime: 'image/gif',
    });
    expect(gif.status).toBe(400);
    expect(fieldPaths(gif)).toEqual(['mime']);

    const big = await requestUpload(accessToken, {
      ...uploadBody(bytesOf('x'), 'avatar', 'image/png'),
      sizeBytes: 5 * 1024 * 1024 + 1,
    });
    expect(big.status).toBe(400);
    expect(fieldPaths(big)).toEqual(['sizeBytes']);
    expect(big.body.error.details.fields[0].message).toContain('5 MB');
  });

  it('note_voice: durationSec required, 1-600; other purposes reject it', async () => {
    const { accessToken } = await advocate();
    const voice = uploadBody(bytesOf('audio'), 'note_voice', 'audio/m4a');
    expect(fieldPaths(await requestUpload(accessToken, voice))).toEqual(['durationSec']);
    expect(fieldPaths(await requestUpload(accessToken, { ...voice, durationSec: 601 }))).toEqual([
      'durationSec',
    ]);
    expect(
      fieldPaths(
        await requestUpload(accessToken, { ...uploadBody(bytesOf('x')), durationSec: 10 }),
      ),
    ).toEqual(['durationSec']);
  });

  it('403 for a purpose the role cannot upload, and for system purposes', async () => {
    const client = await signUpClient();
    for (const purpose of ['verification', 'document', 'resume']) {
      const res = await requestUpload(client.accessToken, uploadBody(bytesOf('x'), purpose));
      expect(res.status, purpose).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    const adv = await advocate();
    for (const purpose of ['report', 'act']) {
      const res = await requestUpload(adv.accessToken, uploadBody(bytesOf('x'), purpose));
      expect(res.status, purpose).toBe(403);
    }
  });

  it('403 PREMIUM_REQUIRED for video without Premium', async () => {
    const { accessToken } = await advocate();
    const res = await requestUpload(
      accessToken,
      uploadBody(bytesOf('video'), 'post_media', 'video/mp4'),
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PREMIUM_REQUIRED');
  });

  it('422 STORAGE_QUOTA_EXCEEDED when the file would go over the quota', async () => {
    const { accessToken, user } = await advocate();
    await setBytesUsed(user.id, FIVE_GB - 3);
    const res = await requestUpload(accessToken, uploadBody(bytesOf('four')));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('STORAGE_QUOTA_EXCEEDED');
    expect(res.body.error.details).toEqual({ bytesUsed: FIVE_GB - 3, quotaBytes: FIVE_GB });
  });
});

withS3('upload flow (real S3)', () => {
  it('happy path: request → PUT → complete → download returns the same bytes; quota counted', async () => {
    const { accessToken, user } = await advocate();
    const bytes = bytesOf('%PDF-1.4 a tiny test document');

    const ticketRes = await requestUpload(accessToken, uploadBody(bytes));
    expect(ticketRes.status).toBe(201);
    const ticket = ticketRes.body as Ticket;
    expect(ticket).toMatchObject({ method: 'PUT', fileId: expect.any(String) });
    expect(ticket.headers).toEqual({
      'Content-Type': 'application/pdf',
      'Content-Length': String(bytes.length),
      'x-amz-checksum-sha256': Buffer.from(sha256(bytes), 'hex').toString('base64'),
    });
    expect(new Date(ticket.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const pending = await fileRow(ticket.fileId);
    expect(pending).toMatchObject({
      owner_id: user.id,
      bucket: TEST_S3.bucket,
      key: `document/${user.id}/${ticket.fileId}`,
      upload_status: 'pending',
      scan_status: 'pending',
    });

    expect((await putToS3(ticket, bytes)).status).toBe(200);
    const done = await complete(accessToken, ticket.fileId);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      id: ticket.fileId,
      purpose: 'document',
      mime: 'application/pdf',
      sizeBytes: bytes.length,
      uploadStatus: 'uploaded',
      scanStatus: 'pending',
      durationSec: null,
    });
    expect(await bytesUsed(user.id)).toBe(bytes.length);

    const me = await request(app).get('/v1/me').set(bearer(accessToken));
    expect(me.body.storage.bytesUsed).toBe(bytes.length);

    const link = await downloadUrl(accessToken, ticket.fileId);
    expect(link.status).toBe(200);
    const expiresInSec = (new Date(link.body.expiresAt).getTime() - Date.now()) / 1000;
    expect(expiresInSec).toBeGreaterThan(250);
    expect(expiresInSec).toBeLessThanOrEqual(300);
    const download = await fetch(link.body.url);
    expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it('complete twice is a no-op (quota counted once)', async () => {
    const { accessToken, user } = await advocate();
    const bytes = bytesOf('twice');
    const fileId = await uploadFile(accessToken, bytes);
    const again = await complete(accessToken, fileId);
    expect(again.status).toBe(200);
    expect(await bytesUsed(user.id)).toBe(bytes.length);
  });

  it('409 UPLOAD_NOT_FOUND when complete is called before the PUT', async () => {
    const { accessToken } = await advocate();
    const ticket = await requestUpload(accessToken, uploadBody(bytesOf('later')));
    const res = await complete(accessToken, ticket.body.fileId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('UPLOAD_NOT_FOUND');
  });

  it('S3 rejects a PUT with other bytes or another content type', async () => {
    const { accessToken } = await advocate();
    const bytes = bytesOf('original!');
    const ticket = (await requestUpload(accessToken, uploadBody(bytes))).body as Ticket;
    expect((await putToS3(ticket, bytesOf('tampered!'))).ok).toBe(false);
    expect((await putToS3(ticket, bytes, { 'Content-Type': 'text/html' })).ok).toBe(false);
    expect((await complete(accessToken, ticket.fileId)).status).toBe(409);
  });

  it('422 UPLOAD_MISMATCH when the stored object differs; the file is discarded', async () => {
    const { accessToken, user } = await advocate();
    const bytes = bytesOf('declared');
    const ticket = (await requestUpload(accessToken, uploadBody(bytes))).body as Ticket;
    await s3Client().send(
      new PutObjectCommand({
        Bucket: TEST_S3.bucket,
        Key: `document/${user.id}/${ticket.fileId}`,
        Body: bytesOf('something else entirely'),
        ContentType: 'application/pdf',
      }),
    );
    const res = await complete(accessToken, ticket.fileId);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UPLOAD_MISMATCH');
    expect((await fileRow(ticket.fileId))?.deleted_at).not.toBeNull();
    expect(await bytesUsed(user.id)).toBe(0);
  });

  it('422 STORAGE_QUOTA_EXCEEDED at complete if the quota filled up meanwhile', async () => {
    const { accessToken, user } = await advocate();
    const bytes = bytesOf('racing upload');
    const ticket = (await requestUpload(accessToken, uploadBody(bytes))).body as Ticket;
    await putToS3(ticket, bytes);
    await setBytesUsed(user.id, FIVE_GB - 1);
    const res = await complete(accessToken, ticket.fileId);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('STORAGE_QUOTA_EXCEEDED');
    expect((await fileRow(ticket.fileId))?.deleted_at).not.toBeNull();
    expect(await bytesUsed(user.id)).toBe(FIVE_GB - 1);
  });

  it('Premium: 50 GB quota and video uploads allowed', async () => {
    const { accessToken, user } = await advocate();
    await makePremium(user.id);
    await setBytesUsed(user.id, FIVE_GB + 10);
    const video = await requestUpload(
      accessToken,
      uploadBody(bytesOf('video'), 'post_media', 'video/mp4'),
    );
    expect(video.status).toBe(201);
  });

  it('avatar and verification do not count toward the quota; verification uses its own bucket', async () => {
    const { accessToken, user } = await advocate();
    await setBytesUsed(user.id, FIVE_GB);
    const avatarId = await uploadFile(accessToken, bytesOf('png'), 'avatar', 'image/png');
    const kycId = await uploadFile(accessToken, bytesOf('pdf'), 'verification', 'application/pdf');
    expect(await bytesUsed(user.id)).toBe(FIVE_GB);
    expect((await fileRow(kycId))?.bucket).toBe(TEST_S3.verificationBucket);
    expect((await fileRow(avatarId))?.bucket).toBe(TEST_S3.bucket);
  });

  it('note_voice stores durationSec', async () => {
    const { accessToken } = await advocate();
    const id = await uploadFile(accessToken, bytesOf('m4a'), 'note_voice', 'audio/m4a', {
      durationSec: 42,
    });
    expect((await fileRow(id))?.duration_sec).toBe(42);
  });
});

withS3('access to other users’ files', () => {
  it('404 on complete / url / delete for someone else’s file', async () => {
    const owner = await advocate();
    const other = await advocate();
    const fileId = await uploadFile(owner.accessToken, bytesOf('private'));
    for (const res of [
      await complete(other.accessToken, fileId),
      await downloadUrl(other.accessToken, fileId),
      await deleteFile(other.accessToken, fileId),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect((await fileRow(fileId))?.deleted_at).toBeNull();
  });

  it('any signed-in user can get a profile photo link (1 hour)', async () => {
    const owner = await advocate();
    const client = await signUpClient();
    const avatarId = await uploadFile(owner.accessToken, bytesOf('face'), 'avatar', 'image/jpeg');
    const res = await downloadUrl(client.accessToken, avatarId);
    expect(res.status).toBe(200);
    const expiresInSec = (new Date(res.body.expiresAt).getTime() - Date.now()) / 1000;
    expect(expiresInSec).toBeGreaterThan(3500);
  });

  it('404 for a random id; 403 FILE_INFECTED when the scan flagged it', async () => {
    const { accessToken } = await advocate();
    expect((await downloadUrl(accessToken, randomUUID())).status).toBe(404);
    const fileId = await uploadFile(accessToken, bytesOf('eicar'));
    await db
      .updateTable('files')
      .set({ scan_status: 'infected' })
      .where('id', '=', fileId)
      .execute();
    const res = await downloadUrl(accessToken, fileId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FILE_INFECTED');
  });

  it('400 for a malformed id', async () => {
    const { accessToken } = await advocate();
    expect((await downloadUrl(accessToken, 'not-a-uuid')).status).toBe(400);
  });
});

withS3('DELETE /v1/files/:id', () => {
  it('soft-deletes an unused file and gives the space back', async () => {
    const { accessToken, user } = await advocate();
    const bytes = bytesOf('to be deleted');
    const fileId = await uploadFile(accessToken, bytes);
    expect(await bytesUsed(user.id)).toBe(bytes.length);

    const res = await deleteFile(accessToken, fileId);
    expect(res.status).toBe(204);
    expect((await fileRow(fileId))?.deleted_at).not.toBeNull();
    expect(await bytesUsed(user.id)).toBe(0);
    expect((await deleteFile(accessToken, fileId)).status).toBe(404);
    expect((await downloadUrl(accessToken, fileId)).status).toBe(404);
  });

  it('409 FILE_IN_USE for a file that is attached (current avatar)', async () => {
    const { accessToken } = await advocate();
    const avatarId = await uploadFile(accessToken, bytesOf('me'), 'avatar', 'image/png');
    await request(app).patch('/v1/me').set(bearer(accessToken)).send({ avatarFileId: avatarId });
    const res = await deleteFile(accessToken, avatarId);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('FILE_IN_USE');
  });
});

withS3('Idempotency-Key on POST /v1/files/uploads', () => {
  it('a repeat returns the first response; a different body is 422; no key creates new files', async () => {
    const { accessToken } = await advocate();
    const body = uploadBody(bytesOf('idem'));
    const key = randomUUID();

    const first = await requestUpload(accessToken, body, key);
    const second = await requestUpload(accessToken, body, key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    const count = await db
      .selectFrom('files')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(1);

    const reused = await requestUpload(accessToken, uploadBody(bytesOf('other')), key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const a = await requestUpload(accessToken, body);
    const b = await requestUpload(accessToken, body);
    expect(a.body.fileId).not.toBe(b.body.fileId);
  });

  it('keys are per user', async () => {
    const one = await advocate();
    const two = await advocate();
    const body = uploadBody(bytesOf('shared key'));
    const key = randomUUID();
    const a = await requestUpload(one.accessToken, body, key);
    const b = await requestUpload(two.accessToken, body, key);
    expect(b.status).toBe(201);
    expect(b.body.fileId).not.toBe(a.body.fileId);
  });

  it('after an error the key is freed, so a retry with the same key can succeed', async () => {
    const { accessToken, user } = await advocate();
    const body = uploadBody(bytesOf('retry'));
    const key = randomUUID();
    await setBytesUsed(user.id, FIVE_GB);
    expect((await requestUpload(accessToken, body, key)).status).toBe(422);
    await setBytesUsed(user.id, 0);
    expect((await requestUpload(accessToken, body, key)).status).toBe(201);
  });

  it('400 for a malformed key', async () => {
    const { accessToken } = await advocate();
    const res = await requestUpload(accessToken, uploadBody(bytesOf('x')), 'has spaces!');
    expect(res.status).toBe(400);
    expect(res.body.error.details.fields[0].path).toBe('Idempotency-Key');
  });
});

withS3('PATCH /v1/me avatarFileId', () => {
  const patchMe = (token: string, body: unknown) =>
    request(app)
      .patch('/v1/me')
      .set(bearer(token))
      .send(body as object);

  it('sets the photo: avatarUrl is a working link in /me and in the login response', async () => {
    const { accessToken, idToken, user } = await advocate();
    const bytes = bytesOf('jpeg bytes');
    const avatarId = await uploadFile(accessToken, bytes, 'avatar', 'image/jpeg');

    const res = await patchMe(accessToken, { avatarFileId: avatarId });
    expect(res.status).toBe(200);
    expect(res.body.user.avatarUrl).toEqual(expect.stringContaining(avatarId));
    const photo = await fetch(res.body.user.avatarUrl);
    expect(Buffer.from(await photo.arrayBuffer()).equals(bytes)).toBe(true);

    const row = await db
      .selectFrom('users')
      .select('avatar_file_id')
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(row.avatar_file_id).toBe(avatarId);

    const again = await request(app)
      .post('/v1/auth/google')
      .send({ idToken, device: testDevice() });
    expect(again.body.user.avatarUrl).toEqual(expect.stringContaining(avatarId));
  });

  it('replacing the photo soft-deletes the old file; null removes it', async () => {
    const { accessToken } = await advocate();
    const first = await uploadFile(accessToken, bytesOf('one'), 'avatar', 'image/png');
    const second = await uploadFile(accessToken, bytesOf('two'), 'avatar', 'image/png');
    await patchMe(accessToken, { avatarFileId: first });
    await patchMe(accessToken, { avatarFileId: second });
    expect((await fileRow(first))?.deleted_at).not.toBeNull();
    expect((await fileRow(second))?.deleted_at).toBeNull();

    const cleared = await patchMe(accessToken, { avatarFileId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.user.avatarUrl).toBeNull();
    expect((await fileRow(second))?.deleted_at).not.toBeNull();
  });

  it('rejects someone else’s file (404), a non-avatar file (400), an unfinished upload (409)', async () => {
    const owner = await advocate();
    const other = await advocate();
    const theirs = await uploadFile(other.accessToken, bytesOf('theirs'), 'avatar', 'image/png');
    const res404 = await patchMe(owner.accessToken, { avatarFileId: theirs });
    expect(res404.status).toBe(404);

    const doc = await uploadFile(owner.accessToken, bytesOf('doc'));
    const res400 = await patchMe(owner.accessToken, { avatarFileId: doc });
    expect(res400.status).toBe(400);
    expect(res400.body.error.details.fields[0].path).toBe('avatarFileId');

    const pending = await requestUpload(
      owner.accessToken,
      uploadBody(bytesOf('pending'), 'avatar', 'image/png'),
    );
    const res409 = await patchMe(owner.accessToken, { avatarFileId: pending.body.fileId });
    expect(res409.status).toBe(409);
    expect(res409.body.error.code).toBe('UPLOAD_NOT_COMPLETE');

    expect((await patchMe(owner.accessToken, { avatarFileId: 'nope' })).status).toBe(400);
    const me = await request(app).get('/v1/me').set(bearer(owner.accessToken));
    expect(me.body.user.avatarUrl).toBeNull();
  });
});

withS3('cleanup', () => {
  it('removes stale pending uploads, soft-deleted files (rows + objects) and expired keys', async () => {
    const { accessToken, user } = await advocate();
    const keep = await uploadFile(accessToken, bytesOf('keep me'));
    const gone = await uploadFile(accessToken, bytesOf('delete me'));
    await deleteFile(accessToken, gone);
    const fresh = (await requestUpload(accessToken, uploadBody(bytesOf('fresh')))).body.fileId;
    const stale = (await requestUpload(accessToken, uploadBody(bytesOf('stale')))).body.fileId;
    await db
      .updateTable('files')
      .set({ created_at: sql<Date>`now() - interval '25 hours'` })
      .where('id', '=', stale)
      .execute();
    await db
      .insertInto('idempotency_keys')
      .values({
        user_id: user.id,
        key: 'old',
        method: 'POST',
        path: '/v1/files/uploads',
        request_hash: 'x',
        expires_at: new Date(Date.now() - 1000),
      })
      .execute();

    const goneKey = (await fileRow(gone))!.key;
    const report = await runFileCleanup();
    expect(report.stalePending).toEqual({ removed: 1, failed: 0 });
    expect(report.softDeleted).toEqual({ removed: 1, failed: 0 });
    expect(report.idempotencyKeys).toBe(1);

    expect(await fileRow(stale)).toBeUndefined();
    expect(await fileRow(gone)).toBeUndefined();
    expect(await fileRow(fresh)).toBeDefined();
    expect(await fileRow(keep)).toBeDefined();
    expect(await headObject(TEST_S3.bucket, goneKey)).toBeNull();
  });
});

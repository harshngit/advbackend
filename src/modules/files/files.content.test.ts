import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, signUpWithGoogle } from '../../../tests/helpers/auth.js';
import { resetState } from '../../../tests/helpers/db.js';
import {
  getBytes,
  objectExists,
  pathOf,
  putBytes,
  storedPath,
} from '../../../tests/helpers/storage.js';
import { TEST_STORAGE_DIR } from '../../../tests/test-env.js';
import { createApp } from '../../app.js';
import { db } from '../../db/kysely.js';
import {
  diskSpace,
  fileKeyring,
  signLink,
  storagePath,
  storageSettings,
  verifyLink,
} from '../../lib/storage.js';
import { runFileCleanup } from './files.cleanup.js';

const app = createApp();
const SECRET = 'test-file-url-secret-0000000000000000000000';
const TMP = join(TEST_STORAGE_DIR, '.tmp');

beforeEach(async () => {
  await resetState();
  vi.restoreAllMocks();
});

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface Ticket {
  fileId: string;
  uploadUrl: string;
  headers: Record<string, string>;
}

const advocate = () => signUpWithGoogle(app, { role: 'advocate' });

async function ticketFor(
  token: string,
  bytes: Buffer,
  purpose = 'document',
  mime = 'application/pdf',
): Promise<Ticket> {
  const res = await request(app)
    .post('/v1/files/uploads')
    .set(bearer(token))
    .send({ purpose, mime, sizeBytes: bytes.length, sha256: sha256(bytes) });
  if (res.status !== 201) throw new Error(`uploads ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body as Ticket;
}

const put = (ticket: Ticket, bytes: Buffer, overrides: Record<string, string> = {}) =>
  putBytes(app, ticket.uploadUrl, { ...ticket.headers, ...overrides }, bytes);

const complete = (token: string, fileId: string) =>
  request(app).post(`/v1/files/${fileId}/complete`).set(bearer(token));

async function uploaded(
  token: string,
  bytes: Buffer,
  purpose = 'document',
  mime = 'application/pdf',
) {
  const ticket = await ticketFor(token, bytes, purpose, mime);
  expect((await put(ticket, bytes)).status).toBe(200);
  expect((await complete(token, ticket.fileId)).status).toBe(200);
  return ticket.fileId;
}

async function linkFor(token: string, fileId: string): Promise<string> {
  const res = await request(app).get(`/v1/files/${fileId}/url`).set(bearer(token));
  expect(res.status).toBe(200);
  return res.body.url as string;
}

const fileRow = (id: string) =>
  db.selectFrom('files').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

const tempFilesFor = async (fileId: string) =>
  (await readdir(TMP).catch(() => [] as string[])).filter((n) => n.startsWith(fileId));

const withToken = (url: string, token: string) => {
  const u = new URL(url);
  u.searchParams.set('token', token);
  return u.toString();
};

// A real socket, for streaming without Content-Length and for aborting mid-upload.
let server: http.Server;
let port: number;
beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

function rawPut(
  url: string,
  headers: Record<string, string>,
  write: (req: http.ClientRequest) => void,
): Promise<{ status: number; body: string } | 'aborted'> {
  return new Promise((done) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'PUT', path: pathOf(url), headers },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => done({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', () => done('aborted'));
    write(req);
  });
}

// ---------------------------------------------------------------------------

describe('signed links', () => {
  const id = '0190a6a0-0000-7000-8000-000000000001';
  const other = '0190a6a0-0000-7000-8000-000000000002';
  const now = 1_800_000_000;

  it('accepts a valid token and rejects expired, tampered, other-file and other-action tokens', () => {
    const token = signLink(SECRET, 'get', id, now + 60);
    expect(verifyLink(SECRET, 'get', id, token, now)).toBe(now + 60);

    const codeOf = (fn: () => unknown) => {
      try {
        fn();
        return 'none';
      } catch (err) {
        return (err as { code: string }).code;
      }
    };
    expect(codeOf(() => verifyLink(SECRET, 'get', id, token, now + 60))).toBe('LINK_INVALID');
    const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    expect(codeOf(() => verifyLink(SECRET, 'get', id, tampered, now))).toBe('LINK_INVALID');
    const longer = `${now + 99999}.${token.split('.')[1]}`;
    expect(codeOf(() => verifyLink(SECRET, 'get', id, longer, now))).toBe('LINK_INVALID');
    expect(codeOf(() => verifyLink(SECRET, 'get', other, token, now))).toBe('LINK_INVALID');
    expect(codeOf(() => verifyLink(SECRET, 'put', id, token, now))).toBe('LINK_INVALID');
    expect(
      codeOf(() => verifyLink('another-secret-000000000000000000000', 'get', id, token, now)),
    ).toBe('LINK_INVALID');
    expect(codeOf(() => verifyLink(SECRET, 'get', id, undefined, now))).toBe('LINK_INVALID');
    expect(codeOf(() => verifyLink(SECRET, 'get', id, 'garbage', now))).toBe('LINK_INVALID');
  });

  it('403 LINK_INVALID over HTTP: no token, expired, download token used for upload, other file', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.from('linked');
    const ticket = await ticketFor(accessToken, bytes);
    const otherTicket = await ticketFor(accessToken, Buffer.from('other'));
    const expired = signLink(SECRET, 'put', ticket.fileId, Math.floor(Date.now() / 1000) - 1);
    const getToken = signLink(SECRET, 'get', ticket.fileId, Math.floor(Date.now() / 1000) + 60);
    const foreign = new URL(otherTicket.uploadUrl).searchParams.get('token') as string;
    const noToken = `http://api.test/v1/files/${ticket.fileId}/content`;

    for (const url of [
      noToken,
      withToken(ticket.uploadUrl, expired),
      withToken(ticket.uploadUrl, getToken),
      withToken(ticket.uploadUrl, foreign),
    ]) {
      const res = await putBytes(app, url, ticket.headers, bytes);
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body.toString()).error.code).toBe('LINK_INVALID');
    }
    expect(await tempFilesFor(ticket.fileId)).toEqual([]);
  });
});

describe('PUT /v1/files/:id/content', () => {
  it('413 when more bytes arrive than declared (streamed, no Content-Length); nothing left on disk', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.from('declared size');
    const ticket = await ticketFor(accessToken, bytes);
    const res = await rawPut(
      ticket.uploadUrl,
      { 'Content-Type': 'application/pdf', 'Transfer-Encoding': 'chunked' },
      (req) => {
        req.write(bytes);
        req.end(Buffer.alloc(64 * 1024, 1));
      },
    );
    expect(res).not.toBe('aborted');
    if (res !== 'aborted') {
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body).error.code).toBe('PAYLOAD_TOO_LARGE');
    }
    expect(await tempFilesFor(ticket.fileId)).toEqual([]);
    expect(await objectExists(await fileRow(ticket.fileId))).toBe(false);
  });

  it('400 when Content-Length differs from the declared size', async () => {
    const { accessToken } = await advocate();
    const ticket = await ticketFor(accessToken, Buffer.from('12345'));
    const res = await putBytes(app, ticket.uploadUrl, ticket.headers, Buffer.from('123456'));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body.toString()).error.details.fields[0].path).toBe('Content-Length');
  });

  it('422 UPLOAD_MISMATCH on a SHA-256 mismatch; 400 on a wrong Content-Type; nothing stored', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.from('the real bytes');
    const ticket = await ticketFor(accessToken, bytes);

    const wrongBytes = await put(ticket, Buffer.from('the fake bytes'));
    expect(wrongBytes.status).toBe(422);
    expect(JSON.parse(wrongBytes.body.toString()).error.code).toBe('UPLOAD_MISMATCH');

    const wrongType = await put(ticket, bytes, { 'Content-Type': 'image/png' });
    expect(wrongType.status).toBe(400);
    expect(JSON.parse(wrongType.body.toString()).error.details.fields[0]).toMatchObject({
      location: 'headers',
      path: 'Content-Type',
    });

    expect(await objectExists(await fileRow(ticket.fileId))).toBe(false);
    expect(await tempFilesFor(ticket.fileId)).toEqual([]);
  });

  it('a failed PUT can be retried; the same PUT twice is fine; PUT after complete is 409', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.from('retry me');
    const ticket = await ticketFor(accessToken, bytes);
    expect((await put(ticket, Buffer.from('wrong me'))).status).toBe(422);
    expect((await put(ticket, bytes)).status).toBe(200);
    expect((await put(ticket, bytes)).status).toBe(200);
    expect((await complete(accessToken, ticket.fileId)).status).toBe(200);

    const after = await put(ticket, bytes);
    expect(after.status).toBe(409);
    expect(JSON.parse(after.body.toString()).error.code).toBe('UPLOAD_ALREADY_COMPLETE');
  });

  it('an aborted upload leaves no temp file and can be retried', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.alloc(256 * 1024, 7);
    const ticket = await ticketFor(accessToken, bytes);
    await rawPut(
      ticket.uploadUrl,
      { 'Content-Type': 'application/pdf', 'Content-Length': String(bytes.length) },
      (req) => {
        req.write(bytes.subarray(0, 1024), () => setTimeout(() => req.destroy(), 100));
      },
    );
    await vi.waitFor(async () => expect(await tempFilesFor(ticket.fileId)).toEqual([]), {
      timeout: 3000,
    });
    expect(await objectExists(await fileRow(ticket.fileId))).toBe(false);

    expect((await put(ticket, bytes)).status).toBe(200);
    expect((await complete(accessToken, ticket.fileId)).status).toBe(200);
  });

  it('files are written 0600 in 0700 folders (POSIX only)', async () => {
    if (process.platform === 'win32') return;
    const { accessToken } = await advocate();
    const id = await uploaded(accessToken, Buffer.from('perms'));
    const { stat } = await import('node:fs/promises');
    const path = storedPath(await fileRow(id));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(resolve(path, '..'))).mode & 0o777).toBe(0o700);
  });
});

describe('GET /v1/files/:id/content', () => {
  it('serves the bytes with safe headers; Range gives 206, an impossible range 416', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.from('0123456789abcdef');
    const id = await uploaded(accessToken, bytes);
    const url = await linkFor(accessToken, id);

    const full = await getBytes(app, url);
    expect(full.status).toBe(200);
    expect(full.body.equals(bytes)).toBe(true);
    expect(full.headers['content-type']).toBe('application/pdf');
    expect(full.headers['x-content-type-options']).toBe('nosniff');
    expect(full.headers['content-disposition']).toBe(`inline; filename="document-${id}.pdf"`);
    expect(full.headers['cache-control']).toBe('private, no-store');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers.etag).toBeTruthy();

    const part = await getBytes(app, url, { Range: 'bytes=2-5' });
    expect(part.status).toBe(206);
    expect(part.body.toString()).toBe('2345');
    expect(part.headers['content-range']).toBe(`bytes 2-5/${bytes.length}`);

    const bad = await getBytes(app, url, { Range: 'bytes=500-600' });
    expect(bad.status).toBe(416);
  });

  it('403 with an upload token, 404 before the upload is complete', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.from('pending');
    const ticket = await ticketFor(accessToken, bytes);
    const withPutToken = await getBytes(app, ticket.uploadUrl);
    expect(withPutToken.status).toBe(403);

    const getToken = signLink(SECRET, 'get', ticket.fileId, Math.floor(Date.now() / 1000) + 60);
    const early = await getBytes(app, withToken(ticket.uploadUrl, getToken));
    expect(early.status).toBe(404);
  });
});

describe('avatar links', () => {
  it('avatarUrl is the same on repeated /me calls; expiry on the hour with at least 1 h left', async () => {
    const { accessToken } = await advocate();
    const avatarId = await uploaded(accessToken, Buffer.from('jpeg'), 'avatar', 'image/jpeg');
    await request(app).patch('/v1/me').set(bearer(accessToken)).send({ avatarFileId: avatarId });

    const first = await request(app).get('/v1/me').set(bearer(accessToken));
    const second = await request(app).get('/v1/me').set(bearer(accessToken));
    const url = first.body.user.avatarUrl as string;
    expect(url).toBeTruthy();
    expect(second.body.user.avatarUrl).toBe(url);

    const exp = Number((new URL(url).searchParams.get('token') ?? '').split('.')[0]);
    expect(exp % 3600).toBe(0);
    expect(exp - Date.now() / 1000).toBeGreaterThanOrEqual(3600 - 5);

    const photo = await getBytes(app, url);
    expect(photo.status).toBe(200);
    expect(photo.headers['cache-control']).toMatch(/^private, max-age=\d+$/);
  });
});

describe('disk space and settings', () => {
  it('503 STORAGE_UNAVAILABLE when the disk is almost full: at request time and at PUT', async () => {
    const { accessToken } = await advocate();
    const bytes = Buffer.from('big enough');
    const ticket = await ticketFor(accessToken, bytes);

    vi.spyOn(diskSpace, 'freeBytes').mockResolvedValue(0);
    const req = await request(app)
      .post('/v1/files/uploads')
      .set(bearer(accessToken))
      .send({
        purpose: 'document',
        mime: 'application/pdf',
        sizeBytes: 5,
        sha256: sha256(Buffer.from('12345')),
      });
    expect(req.status).toBe(503);
    expect(req.body.error.code).toBe('STORAGE_UNAVAILABLE');

    const res = await put(ticket, bytes);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body.toString()).error.code).toBe('STORAGE_UNAVAILABLE');
  });

  it('not configured: uploads 503, avatarUrl null, /health 200 with storage not_configured', async () => {
    const { accessToken } = await advocate();
    const avatarId = await uploaded(accessToken, Buffer.from('png'), 'avatar', 'image/png');
    await request(app).patch('/v1/me').set(bearer(accessToken)).send({ avatarFileId: avatarId });

    vi.spyOn(storageSettings, 'get').mockReturnValue(null);
    const up = await request(app)
      .post('/v1/files/uploads')
      .set(bearer(accessToken))
      .send({
        purpose: 'document',
        mime: 'application/pdf',
        sizeBytes: 3,
        sha256: sha256(Buffer.from('abc')),
      });
    expect(up.status).toBe(503);
    expect(up.body.error.code).toBe('STORAGE_UNAVAILABLE');

    const link = await request(app).get(`/v1/files/${avatarId}/url`).set(bearer(accessToken));
    expect(link.status).toBe(503);

    const me = await request(app).get('/v1/me').set(bearer(accessToken));
    expect(me.status).toBe(200);
    expect(me.body.user.avatarUrl).toBeNull();

    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.checks.storage).toEqual({ status: 'not_configured' });
  });

  it('/health storage: up with freeBytes and no paths; low stays 200; down is 503', async () => {
    const up = await request(app).get('/health');
    expect(up.status).toBe(200);
    expect(up.body.checks.storage).toEqual({ status: 'up', freeBytes: expect.any(Number) });
    expect(JSON.stringify(up.body)).not.toContain('advo-test-storage');

    const real = storageSettings.get()!;
    vi.spyOn(storageSettings, 'get').mockReturnValue({
      ...real,
      minFreeBytes: Number.MAX_SAFE_INTEGER,
    });
    const low = await request(app).get('/health');
    expect(low.status).toBe(200);
    expect(low.body.checks.storage.status).toBe('low');

    const notADir = join(TEST_STORAGE_DIR, 'not-a-dir');
    await writeFile(notADir, 'x');
    vi.spyOn(storageSettings, 'get').mockReturnValue({ ...real, dir: notADir });
    const down = await request(app).get('/health');
    expect(down.status).toBe(503);
    expect(down.body.checks.storage).toEqual({ status: 'down' });
  });
});

describe('path safety', () => {
  const root = resolve(TEST_STORAGE_DIR);
  const owner = '0190a6a0-0000-7000-8000-00000000000a';
  const file = '0190a6a0-0000-7000-8000-00000000000b';

  it('builds paths only from purpose/uuid/uuid inside the root', () => {
    expect(storagePath(root, { bucket: 'main', key: `document/${owner}/${file}` })).toBe(
      join(root, 'main', 'document', owner, file),
    );
    expect(
      storagePath(root, { bucket: 'verification', key: `verification/${owner}/${file}` }),
    ).toBe(join(root, 'verification', owner, file));
    for (const bad of [
      { bucket: 'main', key: `../${owner}/${file}` },
      { bucket: 'main', key: `document/../../${file}` },
      { bucket: 'main', key: `document/${owner}/../${file}` },
      { bucket: 'main', key: `document/${owner}/${file}/x` },
      { bucket: 'main', key: `document/${owner}/not-a-uuid` },
      { bucket: 'main', key: `DOCUMENT/${owner}/${file}` },
      { bucket: '../etc', key: `document/${owner}/${file}` },
      { bucket: 'advo-files', key: `document/${owner}/${file}` },
    ]) {
      expect(() => storagePath(root, bad)).toThrow();
    }
  });
});

describe('verification documents are encrypted at rest', () => {
  const plaintext = Buffer.from('%PDF-1.4 Bar Council ID 12345 secret contents');

  it('encrypted on disk, row flagged with key version 1, decrypted on download; no Range', async () => {
    const { accessToken } = await advocate();
    const id = await uploaded(accessToken, plaintext, 'verification');
    const row = await fileRow(id);
    expect(row).toMatchObject({
      bucket: 'verification',
      encrypted: true,
      encryption_key_version: 1,
    });

    const onDisk = await readFile(storedPath(row));
    expect(onDisk.subarray(0, 4).toString()).toBe('AVE1');
    expect(onDisk.includes(Buffer.from('Bar Council'))).toBe(false);
    expect(onDisk.length).toBe(plaintext.length + 34);

    const url = await linkFor(accessToken, id);
    const dl = await getBytes(app, url);
    expect(dl.status).toBe(200);
    expect(dl.body.equals(plaintext)).toBe(true);
    expect(dl.headers['accept-ranges']).toBe('none');
    expect(dl.headers['cache-control']).toBe('private, no-store');

    const ranged = await getBytes(app, url, { Range: 'bytes=0-3' });
    expect(ranged.status).toBe(200);
    expect(ranged.body.equals(plaintext)).toBe(true);

    const other = await uploaded(accessToken, Buffer.from('plain doc'));
    expect(await fileRow(other)).toMatchObject({ encrypted: false, encryption_key_version: null });
  });

  it('another user cannot get a link to someone’s verification document (404)', async () => {
    const owner = await advocate();
    const other = await advocate();
    const id = await uploaded(owner.accessToken, plaintext, 'verification');
    const res = await request(app).get(`/v1/files/${id}/url`).set(bearer(other.accessToken));
    expect(res.status).toBe(404);
  });

  it('a changed byte on disk fails the integrity check: 500 FILE_INTEGRITY_FAILED, no bytes sent', async () => {
    const { accessToken } = await advocate();
    const id = await uploaded(accessToken, plaintext, 'verification');
    const path = storedPath(await fileRow(id));
    const data = await readFile(path);
    data[30] = (data[30] as number) ^ 0xff;
    await writeFile(path, data);

    const dl = await getBytes(app, await linkFor(accessToken, id));
    expect(dl.status).toBe(500);
    const body = JSON.parse(dl.body.toString());
    expect(body.error.code).toBe('FILE_INTEGRITY_FAILED');
    expect(dl.body.includes(Buffer.from('Bar Council'))).toBe(false);
  });

  it('missing key: verification uploads 503 (others still work); downloads 503', async () => {
    const { accessToken } = await advocate();
    const id = await uploaded(accessToken, plaintext, 'verification');
    const url = await linkFor(accessToken, id);

    vi.spyOn(fileKeyring, 'current').mockReturnValue(undefined);
    vi.spyOn(fileKeyring, 'get').mockReturnValue(undefined);
    const res = await request(app)
      .post('/v1/files/uploads')
      .set(bearer(accessToken))
      .send({
        purpose: 'verification',
        mime: 'application/pdf',
        sizeBytes: plaintext.length,
        sha256: sha256(plaintext),
      });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('STORAGE_UNAVAILABLE');
    await ticketFor(accessToken, Buffer.from('normal doc'));

    const dl = await getBytes(app, url);
    expect(dl.status).toBe(503);
  });
});

describe('cleanup of temp files', () => {
  it('removes .tmp leftovers older than 1 hour and keeps fresh ones', async () => {
    await mkdir(TMP, { recursive: true });
    const old = join(TMP, 'old-upload.part');
    const fresh = join(TMP, 'fresh-upload.part');
    await writeFile(old, 'x');
    await writeFile(fresh, 'y');
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    await utimes(old, twoHoursAgo, twoHoursAgo);

    const report = await runFileCleanup();
    expect(report.tempFiles).toBe(1);
    const left = await readdir(TMP);
    expect(left).toContain('fresh-upload.part');
    expect(left).not.toContain('old-upload.part');
  });
});

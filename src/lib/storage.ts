import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  access,
  constants,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';

/**
 * File storage on the server's own disk (LOCAL_STORAGE_DIR):
 *
 *   main/{purpose}/{ownerId}/{fileId}      general files
 *   verification/{ownerId}/{fileId}        verification documents (AES-256-GCM encrypted)
 *   .tmp/                                  uploads in progress
 *
 * Folders 0700, files 0600. Paths are built only from validated UUIDs and the fixed purpose list,
 * and must resolve inside the root. The app uploads and downloads through signed links to
 * PUT/GET /v1/files/{id}/content?token=… (HMAC with FILE_URL_SECRET, bound to file + action).
 *
 * Missing settings never stop the app: file routes answer 503 STORAGE_UNAVAILABLE instead.
 */

// ---------------------------------------------------------------------------------------------
// Settings

/** Where a file lives: `files.bucket` is 'main' or 'verification'. */
export type StorageArea = 'main' | 'verification';

/** Link lifetimes in seconds. */
export const fileTtls = {
  upload: env.FILE_UPLOAD_URL_TTL_SEC,
  download: env.FILE_DOWNLOAD_URL_TTL_SEC,
  avatar: env.FILE_AVATAR_URL_TTL_SEC,
};

export interface StorageSettings {
  /** Absolute storage root. */
  dir: string;
  secret: string;
  /** Public API origin without a trailing slash, e.g. https://api.advsos360.com */
  baseUrl: string;
  minFreeBytes: number;
}

function parseSettings(): StorageSettings | null {
  const missing: string[] = [];
  if (!env.LOCAL_STORAGE_DIR) missing.push('LOCAL_STORAGE_DIR');
  if (!env.FILE_URL_SECRET || env.FILE_URL_SECRET.length < 32) missing.push('FILE_URL_SECRET');
  let baseUrl: string | undefined;
  try {
    if (env.API_BASE_URL) baseUrl = new URL(env.API_BASE_URL).origin;
  } catch {
    baseUrl = undefined;
  }
  if (!baseUrl) missing.push('API_BASE_URL');

  if (missing.length > 0) {
    if (env.NODE_ENV !== 'test') {
      logger.warn(
        { missing },
        'file storage is not configured: file routes answer 503 STORAGE_UNAVAILABLE',
      );
    }
    return null;
  }
  const dir = env.LOCAL_STORAGE_DIR as string;
  return {
    dir: isAbsolute(dir) ? dir : resolve(dir),
    secret: env.FILE_URL_SECRET as string,
    baseUrl: baseUrl as string,
    minFreeBytes: Math.round(env.LOCAL_STORAGE_MIN_FREE_GB * 1024 ** 3),
  };
}

const parsed = parseSettings();

/**
 * Storage settings, or null when FILE_URL_SECRET (32+ chars), LOCAL_STORAGE_DIR or API_BASE_URL
 * is missing/invalid. An object so tests can stub it.
 */
export const storageSettings = {
  get(): StorageSettings | null {
    return parsed;
  },
};

export const storageUnavailable = (message: string) =>
  new AppError(503, 'STORAGE_UNAVAILABLE', message);

export function requireStorage(): StorageSettings {
  const settings = storageSettings.get();
  if (!settings) throw storageUnavailable('File uploads are not available yet.');
  return settings;
}

export const isStorageConfigured = () => storageSettings.get() !== null;

/** What storage needs to know about a file (from its `files` row). */
export interface StoredFile {
  id: string;
  bucket: string;
  key: string;
  mime: string;
  sizeBytes: number;
  sha256: string | null;
  encrypted: boolean;
  keyVersion: number | null;
}

export function toStoredFile(row: {
  id: string;
  bucket: string;
  key: string;
  mime: string;
  size_bytes: string | number;
  sha256: string | null;
  encrypted: boolean;
  encryption_key_version: number | null;
}): StoredFile {
  return {
    id: row.id,
    bucket: row.bucket,
    key: row.key,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    encrypted: row.encrypted,
    keyVersion: row.encryption_key_version,
  };
}

// ---------------------------------------------------------------------------------------------
// Signed links: token = {exp}.{base64url(HMAC-SHA256(secret, "v1|action|fileId|exp"))}

export type LinkAction = 'put' | 'get';

function linkSignature(secret: string, action: LinkAction, fileId: string, exp: number): string {
  return createHmac('sha256', secret).update(`v1|${action}|${fileId}|${exp}`).digest('base64url');
}

export function signLink(secret: string, action: LinkAction, fileId: string, exp: number): string {
  return `${exp}.${linkSignature(secret, action, fileId, exp)}`;
}

export const linkInvalid = () =>
  AppError.forbidden('This link is invalid or has expired.', 'LINK_INVALID');

/** Throws 403 LINK_INVALID for a malformed, tampered, expired or foreign token. Returns exp. */
export function verifyLink(
  secret: string,
  action: LinkAction,
  fileId: string,
  token: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): number {
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token ?? '');
  if (!match) throw linkInvalid();
  const exp = Number(match[1]);
  const expected = Buffer.from(linkSignature(secret, action, fileId, exp));
  const given = Buffer.from(match[2] as string);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw linkInvalid();
  if (exp <= nowSec) throw linkInvalid();
  return exp;
}

function linkUrl(settings: StorageSettings, fileId: string, token: string): string {
  return `${settings.baseUrl}/v1/files/${fileId}/content?token=${encodeURIComponent(token)}`;
}

// ---------------------------------------------------------------------------------------------
// Encryption of verification documents: AES-256-GCM.
// File layout: MAGIC (4) | key version (uint16 BE) | IV (12) | ciphertext | auth tag (16).
// The header and the file id are bound as additional data, so a file can't be swapped for another
// file's bytes. The key version (files.encryption_key_version) allows rotation later.
// Key: the app's DATA_ENCRYPTION_KEY (version 1). Losing it = encrypted documents are lost.

const MAGIC = Buffer.from('AVE1');
const HEADER_BYTES = MAGIC.length + 2 + 12;
const TAG_BYTES = 16;
export const ENCRYPTION_OVERHEAD_BYTES = HEADER_BYTES + TAG_BYTES;

/** The public example key from .env.example: never used for real documents. */
const EXAMPLE_KEY = 'ZGV2LW9ubHktZGF0YS1rZXktMzItYnl0ZXMtbG9uZyE=';

function fileKeys(): Map<number, Buffer> {
  const map = new Map<number, Buffer>();
  const usable = env.DATA_ENCRYPTION_KEY !== EXAMPLE_KEY || env.NODE_ENV === 'test';
  if (usable) map.set(1, Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64'));
  return map;
}

/** An object so tests can stub it. */
export const fileKeyring = {
  current(): { version: number; key: Buffer } | undefined {
    const key = fileKeys().get(1);
    return key ? { version: 1, key } : undefined;
  },
  get(version: number): Buffer | undefined {
    return fileKeys().get(version);
  },
};

export const encryptionUnavailable = () =>
  storageUnavailable('Secure document storage is not available right now.');

/** Encryption for a new file in this area; throws 503 when the key is missing. */
export function encryptionFor(area: StorageArea): {
  encrypted: boolean;
  keyVersion: number | null;
} {
  if (area !== 'verification') return { encrypted: false, keyVersion: null };
  const key = fileKeyring.current();
  if (!key) throw encryptionUnavailable();
  return { encrypted: true, keyVersion: key.version };
}

/** Streams plaintext → header | ciphertext | tag. */
export function encryptStream(key: Buffer, version: number, fileId: string): Transform {
  const iv = randomBytes(12);
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header.writeUInt16BE(version, MAGIC.length);
  iv.copy(header, MAGIC.length + 2);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.concat([header, Buffer.from(fileId)]));
  let headerSent = false;
  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      if (!headerSent) {
        this.push(header);
        headerSent = true;
      }
      cb(null, cipher.update(chunk));
    },
    flush(cb: TransformCallback) {
      if (!headerSent) this.push(header);
      this.push(cipher.final());
      cb(null, cipher.getAuthTag());
    },
  });
}

/**
 * Decrypts a whole file and verifies the auth tag before anything is returned.
 * Throws 503 when the key version is unknown, 500 FILE_INTEGRITY_FAILED when the bytes were
 * changed or belong to another file.
 */
export function decryptFile(data: Buffer, fileId: string, expectedVersion: number): Buffer {
  const integrity = () =>
    new AppError(500, 'FILE_INTEGRITY_FAILED', 'This file could not be read.');
  if (data.length < ENCRYPTION_OVERHEAD_BYTES || !data.subarray(0, 4).equals(MAGIC)) {
    throw integrity();
  }
  const version = data.readUInt16BE(MAGIC.length);
  if (version !== expectedVersion) throw integrity();
  const key = fileKeyring.get(version);
  if (!key) throw encryptionUnavailable();
  const header = data.subarray(0, HEADER_BYTES);
  const iv = data.subarray(MAGIC.length + 2, HEADER_BYTES);
  const tag = data.subarray(data.length - TAG_BYTES);
  const body = data.subarray(HEADER_BYTES, data.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.concat([header, Buffer.from(fileId)]));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw integrity();
  }
}

// ---------------------------------------------------------------------------------------------
// Paths and disk

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY_PATTERN = new RegExp(`^([a-z_]+)/(${UUID})/(${UUID})$`);
const TMP_DIR = '.tmp';

/**
 * Absolute path of a stored file. Refuses a bucket other than main/verification, a key that isn't
 * `{purpose}/{uuid}/{uuid}`, and anything resolving outside the root.
 */
export function storagePath(root: string, file: Pick<StoredFile, 'bucket' | 'key'>): string {
  const match = KEY_PATTERN.exec(file.key);
  if (!match) throw new Error('refusing unsafe storage key');
  const [, purpose, ownerId, fileId] = match as unknown as [string, string, string, string];
  let full: string;
  if (file.bucket === 'verification') full = resolve(root, 'verification', ownerId, fileId);
  else if (file.bucket === 'main') full = resolve(root, 'main', purpose, ownerId, fileId);
  else throw new Error('refusing unknown storage area');
  if (!full.startsWith(resolve(root) + sep)) throw new Error('refusing path outside storage root');
  return full;
}

/** The path relative to the root (for res.sendFile with `root`). */
export function relativeStoragePath(root: string, file: Pick<StoredFile, 'bucket' | 'key'>) {
  return storagePath(root, file).slice(resolve(root).length + 1);
}

/** Free space on the storage volume. An object so tests can stub it. */
export const diskSpace = {
  async freeBytes(dir: string): Promise<number> {
    const s = await statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  },
};

async function ensureRoot(root: string): Promise<void> {
  await mkdir(join(root, TMP_DIR), { recursive: true, mode: 0o700 });
}

/** Throws 503 STORAGE_UNAVAILABLE when storing `sizeBytes` more would go below the free minimum. */
export async function checkCapacity(sizeBytes: number): Promise<void> {
  const settings = requireStorage();
  await ensureRoot(settings.dir);
  const free = await diskSpace.freeBytes(settings.dir).catch(() => 0);
  if (free - sizeBytes < settings.minFreeBytes) {
    logger.error({ freeBytes: free, sizeBytes }, 'file storage: refusing upload, disk almost full');
    throw storageUnavailable('Storage is full right now. Please try again later.');
  }
}

// ---------------------------------------------------------------------------------------------
// Operations used by the files module

export function uploadTarget(file: StoredFile): {
  url: string;
  headers: Record<string, string>;
  expiresAt: Date;
} {
  const settings = requireStorage();
  const exp = Math.floor(Date.now() / 1000) + fileTtls.upload;
  return {
    url: linkUrl(settings, file.id, signLink(settings.secret, 'put', file.id, exp)),
    headers: { 'Content-Type': file.mime, 'Content-Length': String(file.sizeBytes) },
    expiresAt: new Date(exp * 1000),
  };
}

/** Plaintext size of the stored file, or null if it isn't there. */
export async function storedSize(file: StoredFile): Promise<number | null> {
  const settings = requireStorage();
  try {
    const s = await stat(storagePath(settings.dir, file));
    return s.size - (file.encrypted ? ENCRYPTION_OVERHEAD_BYTES : 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Signed download link. `stable` (avatars): the expiry is rounded to a whole `ttlSec` boundary
 * (the hour for avatars), so every call in that window returns the same URL and image caches keep
 * working. Lifetime then is between ttl and 2×ttl.
 */
export function downloadUrl(
  file: StoredFile,
  options: { ttlSec: number; stable?: boolean },
): { url: string; expiresAt: Date } {
  const settings = requireStorage();
  const { ttlSec, stable } = options;
  const now = Math.floor(Date.now() / 1000);
  const exp = stable ? (Math.floor(now / ttlSec) + 2) * ttlSec : now + ttlSec;
  return {
    url: linkUrl(settings, file.id, signLink(settings.secret, 'get', file.id, exp)),
    expiresAt: new Date(exp * 1000),
  };
}

/** Deletes the stored bytes; a file that is already gone is not an error. */
export async function removeStored(file: Pick<StoredFile, 'bucket' | 'key'>): Promise<void> {
  const settings = requireStorage();
  await rm(storagePath(settings.dir, file), { force: true });
}

/** Counts bytes, stops past `limit` (413), and hashes the plaintext. */
function meter(limit: number) {
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      bytes += chunk.length;
      if (bytes > limit) {
        cb(new AppError(413, 'PAYLOAD_TOO_LARGE', 'The file is larger than declared.'));
        return;
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  return { stream, bytes: () => bytes, digest: () => hash.digest('hex') };
}

/**
 * Streams an upload to `.tmp/`, checking size and SHA-256 as it goes (encrypting verification
 * documents on the way), then fsyncs and renames it into place. Never held in memory. Any failure
 * (too large, mismatch, client gone) removes the temp file, so the upload can simply be retried.
 */
export async function receiveUpload(
  file: StoredFile,
  body: Readable,
  /** Optional same-length rewrite after the size + SHA-256 check (photo metadata blanking). */
  rewrite?: Transform,
): Promise<void> {
  const settings = requireStorage();
  await ensureRoot(settings.dir);
  const tmp = join(settings.dir, TMP_DIR, `${file.id}.${randomBytes(6).toString('hex')}`);
  const counter = meter(file.sizeBytes);

  let encrypt: Transform | undefined;
  if (file.encrypted) {
    const key = file.keyVersion !== null ? fileKeyring.get(file.keyVersion) : undefined;
    if (!key || file.keyVersion === null) throw encryptionUnavailable();
    encrypt = encryptStream(key, file.keyVersion, file.id);
  }

  try {
    const out = createWriteStream(tmp, { flags: 'wx', mode: 0o600, flush: true });
    const steps: (Transform | NodeJS.WritableStream)[] = [counter.stream];
    if (rewrite) steps.push(rewrite);
    if (encrypt) steps.push(encrypt);
    await pipeline([body, ...steps, out]);

    if (counter.bytes() !== file.sizeBytes || counter.digest() !== file.sha256) {
      throw AppError.businessRule(
        'UPLOAD_MISMATCH',
        "The uploaded bytes don't match the declared size or SHA-256.",
      );
    }
    const target = storagePath(settings.dir, file);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Whole decrypted file (verification docs, max 10 MB); the auth tag is checked first. */
export async function readDecrypted(file: StoredFile): Promise<Buffer> {
  const settings = requireStorage();
  if (file.keyVersion === null) throw encryptionUnavailable();
  return decryptFile(await readFile(storagePath(settings.dir, file)), file.id, file.keyVersion);
}

/**
 * Large encrypted files (SOS videos): decrypted as a stream, never whole in memory. The auth tag is
 * checked at the end, so a changed file ends the stream with an error (the response is cut off and
 * the app sees a broken download) instead of sending a bad tail silently.
 */
export async function openDecryptedStream(
  file: StoredFile,
): Promise<{ size: number; stream: Readable }> {
  const settings = requireStorage();
  if (file.keyVersion === null) throw encryptionUnavailable();
  const integrity = () =>
    new AppError(500, 'FILE_INTEGRITY_FAILED', 'This file could not be read.');
  const path = storagePath(settings.dir, file);
  const fh = await open(path, 'r');
  let header: Buffer;
  let tag: Buffer;
  let total: number;
  try {
    total = (await fh.stat()).size;
    if (total < ENCRYPTION_OVERHEAD_BYTES) throw integrity();
    header = Buffer.alloc(HEADER_BYTES);
    tag = Buffer.alloc(TAG_BYTES);
    await fh.read(header, 0, HEADER_BYTES, 0);
    await fh.read(tag, 0, TAG_BYTES, total - TAG_BYTES);
  } finally {
    await fh.close();
  }
  if (!header.subarray(0, 4).equals(MAGIC)) throw integrity();
  const version = header.readUInt16BE(MAGIC.length);
  if (version !== file.keyVersion) throw integrity();
  const key = fileKeyring.get(version);
  if (!key) throw encryptionUnavailable();
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length + 2));
  decipher.setAAD(Buffer.concat([header, Buffer.from(file.id)]));
  decipher.setAuthTag(tag);
  const size = total - ENCRYPTION_OVERHEAD_BYTES;
  const source = createReadStream(path, { start: HEADER_BYTES, end: total - TAG_BYTES - 1 });
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      cb(null, decipher.update(chunk));
    },
    flush(cb: TransformCallback) {
      try {
        cb(null, decipher.final());
      } catch {
        cb(integrity());
      }
    },
  });
  source.on('error', (err) => stream.destroy(err));
  source.pipe(stream);
  return { size, stream };
}

/** Deletes `.tmp` leftovers older than `maxAgeMs` (crashed or abandoned uploads). */
export async function sweepTempFiles(maxAgeMs: number): Promise<number> {
  const settings = storageSettings.get();
  if (!settings) return 0;
  const dir = join(settings.dir, TMP_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const path = join(dir, name);
    try {
      const s = await stat(path);
      if (Date.now() - s.mtimeMs > maxAgeMs) {
        await rm(path, { force: true });
        removed += 1;
      }
    } catch {
      // vanished meanwhile
    }
  }
  return removed;
}

export interface StorageHealth {
  status: 'up' | 'low' | 'down' | 'not_configured';
  freeBytes?: number;
}

/** For /health: status and free bytes, never paths. */
export async function storageHealth(): Promise<StorageHealth> {
  const settings = storageSettings.get();
  if (!settings) return { status: 'not_configured' };
  try {
    await ensureRoot(settings.dir);
    await access(settings.dir, constants.W_OK);
    const freeBytes = await diskSpace.freeBytes(settings.dir);
    return { status: freeBytes < settings.minFreeBytes ? 'low' : 'up', freeBytes };
  } catch {
    return { status: 'down' };
  }
}

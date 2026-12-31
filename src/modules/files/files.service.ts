import { checkEntitlement } from '../billing/entitlements.js';
import { env } from '../../config/env.js';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import type { UserRole } from '../../lib/jwt.js';
import { logger } from '../../lib/logger.js';
import * as storage from '../../lib/storage.js';
import { uuidv7 } from '../../lib/uuid.js';
import * as authRepo from '../auth/auth.repo.js';
import { PREMIUM_QUOTA_BYTES } from '../me/me.repo.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { canReadFile } from './access.js';
import * as repo from './files.repo.js';
import type { CreateUploadBody } from './files.schemas.js';
import { purposeRule, type FilePurpose } from './purposes.js';

export interface Caller {
  userId: string;
  role: UserRole;
}

export interface FileView {
  id: string;
  purpose: string;
  mime: string;
  sizeBytes: number;
  sha256: string | null;
  durationSec: number | null;
  uploadStatus: 'pending' | 'uploaded';
  scanStatus: 'pending' | 'clean' | 'infected';
  createdAt: string;
  completedAt: string | null;
}

export interface UploadTicket {
  fileId: string;
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
}

export function toFileView(row: repo.FileRow): FileView {
  return {
    id: row.id,
    purpose: row.purpose,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    durationSec: row.duration_sec,
    uploadStatus: row.upload_status as FileView['uploadStatus'],
    scanStatus: row.scan_status as FileView['scanStatus'],
    createdAt: new Date(row.created_at).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
  };
}

const MB = 1024 * 1024;
const formatMb = (bytes: number) => `${Math.round((bytes / MB) * 10) / 10} MB`;

const fieldError = (path: string, message: string) =>
  AppError.validation([{ location: 'body', path, message, code: 'custom' }]);

const fileNotFound = () => AppError.notFound('File not found.');

const quotaExceeded = (usage: { bytesUsed: number; quotaBytes: number }) =>
  AppError.businessRule(
    'STORAGE_QUOTA_EXCEEDED',
    `You've used ${formatMb(usage.bytesUsed)} of ${formatMb(usage.quotaBytes)}. Delete some files or upgrade to Premium.`,
    usage,
  );

/** The user's storage limit: storage_usage.quota_bytes, raised to 50 GB while Premium is active. */
export async function usageFor(
  userId: string,
): Promise<{ bytesUsed: number; quotaBytes: number; premium: boolean }> {
  const [subject, usage] = await Promise.all([
    authRepo.loadAuthSubject(db, userId),
    repo.getUsage(db, userId),
  ]);
  const premium = subject?.premium ?? false;
  const bytesUsed = usage?.bytesUsed ?? 0;
  const baseQuota = usage?.quotaBytes ?? 5 * 1024 ** 3;
  return {
    bytesUsed,
    quotaBytes: premium ? Math.max(baseQuota, PREMIUM_QUOTA_BYTES) : baseQuota,
    premium,
  };
}

/**
 * POST /v1/files/uploads (spec-v1 §2, §8.4): checks the purpose's rules and the quota, records a
 * pending file and returns a signed PUT link (our own /v1/files/{id}/content) for exactly those bytes.
 */
export async function createUpload(caller: Caller, body: CreateUploadBody): Promise<UploadTicket> {
  const rule = purposeRule(body.purpose);

  if (rule.uploaders === 'system') {
    throw AppError.forbidden('These files are created by the app and cannot be uploaded.');
  }
  if (rule.uploaders !== 'any' && !rule.uploaders.includes(caller.role)) {
    throw AppError.forbidden(`Your account can't upload ${body.purpose} files.`);
  }

  const mimeRule = rule.mimes[body.mime];
  if (!mimeRule) {
    throw fieldError(
      'mime',
      `This file type isn't allowed here. Allowed: ${Object.keys(rule.mimes).join(', ')}.`,
    );
  }
  if (body.sizeBytes > mimeRule.maxBytes) {
    throw fieldError(
      'sizeBytes',
      `This file is too large. The limit is ${formatMb(mimeRule.maxBytes)}.`,
    );
  }
  if (rule.maxDurationSec !== undefined) {
    if (body.durationSec === undefined) throw fieldError('durationSec', 'durationSec is required.');
    if (body.durationSec > rule.maxDurationSec) {
      throw fieldError('durationSec', `Must be at most ${rule.maxDurationSec} seconds.`);
    }
  } else if (body.durationSec !== undefined && !rule.durationOptional) {
    throw fieldError('durationSec', 'durationSec is only used for voice notes.');
  }

  // Module 18d: a video needs the plan's videoPostsPerMonth (402 before any bytes are sent).
  if (body.purpose === 'feed_video') await checkEntitlement(caller.userId, 'videoPostsPerMonth');

  const usage = await usageFor(caller.userId);
  if (mimeRule.premium && !usage.premium) {
    throw AppError.forbidden('Video uploads need Advo360 Premium.', 'PREMIUM_REQUIRED');
  }
  if (rule.countsTowardQuota && usage.bytesUsed + body.sizeBytes > usage.quotaBytes) {
    throw quotaExceeded({ bytesUsed: usage.bytesUsed, quotaBytes: usage.quotaBytes });
  }
  if (rule.countsTowardQuota) await checkEntitlement(caller.userId, 'storageMb', body.sizeBytes);

  // Storage checks (503 STORAGE_UNAVAILABLE): configured, key available, disk space.
  storage.requireStorage();
  const bucket = rule.bucket;
  const encryption = storage.encryptionFor(rule.bucket);
  await storage.checkCapacity(body.sizeBytes);
  if (body.purpose === 'feed_video') await checkVideoDisk();
  if (body.purpose === 'sos_video') await checkSosVideoDisk();

  const id = uuidv7();
  // The key never contains anything the user typed (no filenames).
  const key = `${body.purpose}/${caller.userId}/${id}`;
  const put = storage.uploadTarget({
    id,
    bucket,
    key,
    mime: body.mime,
    sizeBytes: body.sizeBytes,
    sha256: body.sha256,
    encrypted: encryption.encrypted,
    keyVersion: encryption.keyVersion,
  });
  await repo.insertFile(db, {
    id,
    ownerId: caller.userId,
    bucket,
    key,
    mime: body.mime,
    sizeBytes: body.sizeBytes,
    sha256: body.sha256,
    purpose: body.purpose,
    durationSec: body.durationSec ?? null,
    encrypted: encryption.encrypted,
    keyVersion: encryption.keyVersion,
  });

  return {
    fileId: id,
    uploadUrl: put.url,
    method: 'PUT',
    headers: put.headers,
    expiresAt: put.expiresAt.toISOString(),
  };
}

let videoDiskOverride: number | null = null;
/** Tests only: pretend the disk has this many free bytes for the feed video check. */
export function setVideoDiskFreeForTests(bytes: number | null): void {
  videoDiskOverride = bytes;
}

/**
 * Module 18d: NEW feed videos are refused while the storage disk has less than
 * FEED_VIDEO_MIN_FREE_DISK_GB free (503 STORAGE_TEMPORARILY_UNAVAILABLE); super admins are told
 * once per UTC day. Other uploads keep only the general minimum (storage.checkCapacity).
 */
async function checkVideoDisk(): Promise<void> {
  const settings = storage.requireStorage();
  const free =
    videoDiskOverride ?? (await storage.diskSpace.freeBytes(settings.dir).catch(() => 0));
  const minBytes = env.FEED_VIDEO_MIN_FREE_DISK_GB * 1024 ** 3;
  if (free >= minBytes) return;
  const freeGb = (free / 1024 ** 3).toFixed(1);
  logger.error({ freeBytes: free, minBytes }, 'feed video upload refused: disk low');
  await notifyAdmins('storage.video_low_disk', {
    context: { freeGb },
    data: { freeGb: Number(freeGb), minGb: env.FEED_VIDEO_MIN_FREE_DISK_GB },
    dedupeKey: `storage.video_low_disk:${new Date().toISOString().slice(0, 10)}`,
  });
  throw new AppError(
    503,
    'STORAGE_TEMPORARILY_UNAVAILABLE',
    'Video uploads are paused for a while. Please try again later; photos and text posts still work.',
  );
}

/**
 * SOS videos are refused while the storage disk has less than SOS_VIDEO_MIN_FREE_DISK_GB free
 * (507 SOS_MEDIA_STORAGE_LOW); text, audio and photos still work. Super admins are told once a day.
 */
async function checkSosVideoDisk(): Promise<void> {
  const settings = storage.requireStorage();
  const free =
    videoDiskOverride ?? (await storage.diskSpace.freeBytes(settings.dir).catch(() => 0));
  const minBytes = env.SOS_VIDEO_MIN_FREE_DISK_GB * 1024 ** 3;
  if (free >= minBytes) return;
  const freeGb = (free / 1024 ** 3).toFixed(1);
  logger.error({ freeBytes: free, minBytes }, 'sos video upload refused: disk low');
  await notifyAdmins('storage.sos_video_low_disk', {
    context: { freeGb },
    data: { freeGb: Number(freeGb), minGb: env.SOS_VIDEO_MIN_FREE_DISK_GB },
    dedupeKey: `storage.sos_video_low_disk:${new Date().toISOString().slice(0, 10)}`,
  });
  throw new AppError(
    507,
    'SOS_MEDIA_STORAGE_LOW',
    'Video cannot be added right now. Your SOS is active; text, audio and photos still work.',
  );
}

/** Loads a live file owned by the caller; anything else is 404 so file ids can't be probed. */
async function ownFile(userId: string, fileId: string): Promise<repo.FileRow> {
  const file = await repo.findLiveFile(db, fileId);
  if (!file || file.owner_id !== userId) throw fileNotFound();
  return file;
}

/**
 * POST /v1/files/:id/complete: confirms the object landed in storage with the declared size, type and
 * checksum, counts it toward the quota and marks it uploaded. Calling it again is a no-op.
 * Virus scanning is not wired up yet: scan_status stays 'pending' (TODO: ClamAV).
 */
export async function completeUpload(caller: Caller, fileId: string): Promise<FileView> {
  const file = await ownFile(caller.userId, fileId);
  if (file.upload_status === 'uploaded') return toFileView(file);

  const size = await storage.storedSize(storage.toStoredFile(file));
  if (size === null) {
    throw AppError.conflict(
      'UPLOAD_NOT_FOUND',
      "We haven't received the file yet. Upload it to uploadUrl, then try again.",
    );
  }
  // The PUT already checked size and SHA-256 before the file was moved into place; this guards
  // against a file changed on disk meanwhile.
  if (size !== Number(file.size_bytes)) {
    await repo.softDelete(db, file.id); // the cleanup script removes the object
    throw AppError.businessRule(
      'UPLOAD_MISMATCH',
      "The uploaded file doesn't match what was declared. Start a new upload.",
    );
  }

  const rule = purposeRule(file.purpose as FilePurpose);
  const usage = rule.countsTowardQuota ? await usageFor(caller.userId) : undefined;

  const outcome = await db.transaction().execute(async (trx) => {
    const locked = await repo.findLiveFile(trx, file.id, { forUpdate: true });
    if (!locked) return { notFound: true as const };
    if (locked.upload_status === 'uploaded') return { file: locked };
    if (usage) {
      await repo.ensureUsageRow(trx, caller.userId);
      const fits = await repo.addUsageWithinQuota(
        trx,
        caller.userId,
        Number(locked.size_bytes),
        usage.quotaBytes,
      );
      if (!fits) {
        await repo.softDelete(trx, locked.id);
        return { overQuota: true as const };
      }
    }
    return { file: await repo.markUploaded(trx, locked.id) };
  });

  if ('notFound' in outcome) throw fileNotFound();
  if ('overQuota' in outcome) {
    const now = await usageFor(caller.userId);
    throw quotaExceeded({ bytesUsed: now.bytesUsed, quotaBytes: now.quotaBytes });
  }
  return toFileView(outcome.file);
}

/**
 * GET /v1/files/:id/url: short-lived download link after an access check. Who may read which
 * file is decided in one place, ./access.ts (owner, profile photos, documents shared with a
 * client, and later chat / feed rules). Not readable → 404.
 */
export async function getDownloadUrl(
  caller: Caller,
  fileId: string,
): Promise<{ url: string; expiresAt: string }> {
  const file = await repo.findLiveFile(db, fileId);
  if (!file) throw fileNotFound();
  if (!(await canReadFile(db, caller, file))) throw fileNotFound();

  if (file.upload_status !== 'uploaded') {
    throw AppError.conflict('UPLOAD_NOT_COMPLETE', 'This upload has not been completed yet.');
  }
  if (file.scan_status === 'infected') {
    throw AppError.forbidden('This file was flagged by the virus scan.', 'FILE_INFECTED');
  }

  const isAvatar = file.purpose === 'avatar';
  const signed = storage.downloadUrl(storage.toStoredFile(file), {
    ttlSec: isAvatar ? storage.fileTtls.avatar : storage.fileTtls.download,
    stable: isAvatar,
  });
  return { url: signed.url, expiresAt: signed.expiresAt.toISOString() };
}

/**
 * DELETE /v1/files/:id: owner only, and only while nothing references the file (409 FILE_IN_USE).
 * Soft delete + quota back; the stored bytes are removed by the cleanup script.
 */
export async function deleteFile(caller: Caller, fileId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const file = await repo.findLiveFile(trx, fileId, { forUpdate: true });
    if (!file || file.owner_id !== caller.userId) throw fileNotFound();
    if (await repo.isAttached(trx, file.id)) {
      throw AppError.conflict(
        'FILE_IN_USE',
        'This file is still in use. Remove it from where it is used first.',
      );
    }
    await softDeleteWithQuota(trx, file);
  });
}

/** Soft delete + quota back (the stored bytes are removed by the cleanup script). */
async function softDeleteWithQuota(trx: authRepo.Executor, file: repo.FileRow): Promise<void> {
  await repo.softDelete(trx, file.id);
  const rule = purposeRule(file.purpose as FilePurpose);
  if (rule.countsTowardQuota && file.upload_status === 'uploaded' && file.owner_id) {
    await repo.subtractUsage(trx, file.owner_id, Number(file.size_bytes));
  }
}

/** A short-lived link for a moderator (the caller has checked access). null = gone or not uploaded. */
export async function signedFile(fileId: string): Promise<{
  url: string;
  expiresAt: string;
  mime: string;
  sizeBytes: number;
  purpose: string;
  durationSec: number | null;
} | null> {
  const file = await repo.findLiveFile(db, fileId);
  if (!file || file.upload_status !== 'uploaded') return null;
  const signed = storage.downloadUrl(storage.toStoredFile(file), {
    ttlSec: storage.fileTtls.download,
  });
  return {
    url: signed.url,
    expiresAt: signed.expiresAt.toISOString(),
    mime: file.mime,
    sizeBytes: Number(file.size_bytes),
    purpose: file.purpose,
    durationSec: file.duration_sec ?? null,
  };
}

/**
 * For features that drop a file they own (a replaced or removed note voice, a purged note): the
 * same soft delete + quota back as DELETE /v1/files/:id, without the in-use check. Call it after
 * the feature row no longer points at the file. A missing or already deleted file is a no-op.
 */
export async function releaseFile(trx: authRepo.Executor, fileId: string): Promise<void> {
  const file = await repo.findLiveFile(trx, fileId, { forUpdate: true });
  if (file) await softDeleteWithQuota(trx, file);
}

/**
 * For routes that accept a fileId (e.g. PATCH /v1/me avatarFileId): the file must belong to the
 * caller, have the right purpose and be fully uploaded. Someone else's (or a missing) file → 404.
 */
export async function assertOwnFile(
  userId: string,
  fileId: string,
  purpose: FilePurpose,
  field: string,
): Promise<repo.FileRow> {
  const file = await ownFile(userId, fileId);
  if (file.purpose !== purpose) {
    throw fieldError(field, `This file was not uploaded as ${purpose}.`);
  }
  if (file.upload_status !== 'uploaded') {
    throw AppError.conflict(
      'UPLOAD_NOT_COMPLETE',
      'Finish the upload (POST /v1/files/{id}/complete) before using this file.',
    );
  }
  if (file.scan_status === 'infected') {
    throw AppError.forbidden('This file was flagged by the virus scan.', 'FILE_INFECTED');
  }
  return file;
}

/**
 * Signed avatar URL for the shared user serializer; null when unset or storage is off.
 * Never throws: a storage problem must not break sign-in or GET /v1/me (it is logged instead).
 */
export async function avatarUrlFor(avatarFileId: string | null): Promise<string | null> {
  if (!avatarFileId) return null;
  const object = await repo.findAvatarObject(db, avatarFileId);
  if (!object) return null;
  if (!storage.isStorageConfigured()) return null;
  try {
    const signed = storage.downloadUrl(storage.toStoredFile(object), {
      ttlSec: storage.fileTtls.avatar,
      stable: true,
    });
    return signed.url;
  } catch (err) {
    logger.warn({ err, avatarFileId }, 'avatarUrl: could not sign the avatar link');
    return null;
  }
}

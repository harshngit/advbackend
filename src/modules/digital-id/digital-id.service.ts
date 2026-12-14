import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import * as storage from '../../lib/storage.js';
import { uuidv7 } from '../../lib/uuid.js';
import type { Executor } from '../auth/auth.repo.js';
import * as filesRepo from '../files/files.repo.js';
import {
  generateIdNumber,
  generateQrToken,
  qrUrlFor,
  QR_TOKEN_PATTERN,
} from './digital-id.config.js';
import * as repo from './digital-id.repo.js';

export type DigitalIdRow = NonNullable<Awaited<ReturnType<typeof repo.findLatest>>>;

/**
 * Copies the verified (encrypted) enrolment photo into a new, unencrypted `public_photo` file
 * owned by the advocate. Only the public verify page links to it. Runs inside the approval
 * transaction: if the transaction fails, the stored copy is removed again.
 */
async function copyPublicPhoto(trx: Executor, advocateId: string, sourceFileId: string) {
  const source = await filesRepo.findLiveFile(trx, sourceFileId);
  if (!source || source.upload_status !== 'uploaded') {
    throw AppError.conflict('VERIFICATION_STATE_CONFLICT', 'The enrolment photo is missing.');
  }
  const settings = storage.requireStorage();
  const stored = storage.toStoredFile(source);
  const bytes = stored.encrypted
    ? await storage.readDecrypted(stored)
    : await readFile(storage.storagePath(settings.dir, stored));

  const id = uuidv7();
  const target: storage.StoredFile = {
    id,
    bucket: 'main',
    key: `public_photo/${advocateId}/${id}`,
    mime: source.mime,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    encrypted: false,
    keyVersion: null,
  };
  await storage.receiveUpload(target, Readable.from([bytes]));
  try {
    await filesRepo.insertFile(trx, {
      id,
      ownerId: advocateId,
      bucket: target.bucket,
      key: target.key,
      mime: target.mime,
      sizeBytes: target.sizeBytes,
      sha256: target.sha256 as string,
      purpose: 'public_photo',
      durationSec: null,
      encrypted: false,
      keyVersion: null,
    });
    await filesRepo.markUploaded(trx, id);
  } catch (err) {
    await storage.removeStored(target).catch(() => undefined);
    throw err;
  }
  return { fileId: id, stored: target };
}

async function newIdNumber(trx: Executor, councilCode: string): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = generateIdNumber(councilCode);
    if (!(await repo.idNumberExists(trx, candidate))) return candidate;
  }
  throw new Error('could not generate a unique Digital ID number');
}

/**
 * On approval (same transaction): issues the Digital ID, or keeps the existing active one, and
 * points it at a fresh public copy of the verified photo. Returns the row and what happened.
 */
export async function issueOnApproval(
  trx: Executor,
  input: { advocateId: string; councilCode: string; photoFileId: string },
): Promise<{ digitalId: DigitalIdRow; issued: boolean; cleanup: () => Promise<void> }> {
  const photo = await copyPublicPhoto(trx, input.advocateId, input.photoFileId);
  const cleanup = () => storage.removeStored(photo.stored).catch(() => undefined);
  try {
    const current = await repo.findLatest(trx, input.advocateId, { forUpdate: true });
    if (current && current.revoked_at === null) {
      if (current.photo_file_id) await filesRepo.softDelete(trx, current.photo_file_id);
      const digitalId = await repo.updateDigitalId(trx, current.id, {
        photo_file_id: photo.fileId,
      });
      return { digitalId, issued: false, cleanup };
    }
    const digitalId = await repo.insertDigitalId(trx, {
      advocateId: input.advocateId,
      idNumber: await newIdNumber(trx, input.councilCode),
      qrToken: generateQrToken(),
      photoFileId: photo.fileId,
    });
    return { digitalId, issued: true, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * On suspension: the ID stops verifying. The public photo copy is soft-deleted at once, so a link
 * fetched earlier stops working too (the public page shows "suspended" and no photo).
 */
export async function revoke(trx: Executor, advocateId: string): Promise<DigitalIdRow | null> {
  const current = await repo.findLatest(trx, advocateId, { forUpdate: true });
  if (!current || current.revoked_at !== null) return null;
  if (current.photo_file_id) await filesRepo.softDelete(trx, current.photo_file_id);
  return repo.updateDigitalId(trx, current.id, { revoked_at: new Date(), photo_file_id: null });
}

/**
 * On reinstatement: the same ID (same printed number and QR) works again. The public photo is
 * copied again from the approved enrolment photo, if that is still kept (`sourcePhotoFileId`
 * null = the documents were purged: no photo). Returns a cleanup for a rolled-back transaction.
 */
export async function restore(
  trx: Executor,
  advocateId: string,
  sourcePhotoFileId: string | null,
): Promise<{ digitalId: DigitalIdRow | null; cleanup: () => Promise<void> }> {
  const noop = async () => undefined;
  const current = await repo.findLatest(trx, advocateId, { forUpdate: true });
  if (!current || current.revoked_at === null) return { digitalId: null, cleanup: noop };
  let photo: Awaited<ReturnType<typeof copyPublicPhoto>> | null = null;
  if (sourcePhotoFileId) {
    const source = await filesRepo.findLiveFile(trx, sourcePhotoFileId);
    if (source?.upload_status === 'uploaded') {
      photo = await copyPublicPhoto(trx, advocateId, sourcePhotoFileId);
    }
  }
  const cleanup = photo
    ? () =>
        storage
          .removeStored((photo as { stored: storage.StoredFile }).stored)
          .catch(() => undefined)
    : noop;
  try {
    const digitalId = await repo.updateDigitalId(trx, current.id, {
      revoked_at: null,
      photo_file_id: photo?.fileId ?? null,
    });
    return { digitalId, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export interface MyDigitalId {
  idNumber: string;
  qrUrl: string;
  issuedAt: string;
  status: 'active';
  walletPassUrl: null;
}

/** GET /v1/advocates/me/digital-id (verified advocates; the route checks the status). */
export async function getMine(advocateId: string): Promise<MyDigitalId> {
  const row = await repo.findLatest(db, advocateId);
  if (!row || row.revoked_at !== null) throw AppError.notFound('No Digital ID yet.');
  return {
    idNumber: row.id_number,
    qrUrl: qrUrlFor(row.qr_token),
    issuedAt: new Date(row.issued_at).toISOString(),
    status: 'active',
    // TODO(wallet): Apple Wallet .pkpass / Google Wallet link — needs the Apple Pass Type ID.
    walletPassUrl: null,
  };
}

export type PublicStatus = 'verified' | 'suspended' | 'revoked';

export interface PublicVerification {
  status: PublicStatus;
  name: string;
  enrolmentNo: string | null;
  stateBarCouncil: string | null;
  idNumber: string;
  verifiedSince: string | null;
  photoUrl: string | null;
}

/**
 * The public verify page / JSON. Shows only what the printed ID already shows: no phone, email,
 * documents or internal ids. The photo is shown only while the ID is valid.
 */
export async function publicVerify(qrToken: string): Promise<PublicVerification> {
  if (!QR_TOKEN_PATTERN.test(qrToken)) throw AppError.notFound('This ID could not be found.');
  const row = await repo.findPublicByQrToken(db, qrToken);
  if (!row) throw AppError.notFound('This ID could not be found.');

  const status: PublicStatus =
    row.revoked_at === null && row.status === 'verified'
      ? 'verified'
      : row.status === 'suspended'
        ? 'suspended'
        : 'revoked';

  let photoUrl: string | null = null;
  if (status === 'verified' && row.photo_file_id) {
    const file = await filesRepo.findLiveFile(db, row.photo_file_id);
    if (file && file.upload_status === 'uploaded' && storage.isStorageConfigured()) {
      try {
        photoUrl = storage.downloadUrl(storage.toStoredFile(file), {
          ttlSec: storage.fileTtls.avatar,
          stable: true,
        }).url;
      } catch (err) {
        logger.warn({ err }, 'public verify: could not sign the photo link');
      }
    }
  }

  return {
    status,
    name: row.roll_name ?? row.full_name ?? '',
    enrolmentNo: row.enrolment_no,
    stateBarCouncil: row.state_bar_council,
    idNumber: row.id_number,
    verifiedSince: row.verified_at ? new Date(row.verified_at).toISOString() : null,
    photoUrl,
  };
}

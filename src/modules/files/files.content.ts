import type { Request, Response } from 'express';
import { pipeline } from 'node:stream/promises';
import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import { stripImageMetadata } from '../../lib/image-metadata.js';
import {
  diskSpace,
  fileTtls,
  openDecryptedStream,
  readDecrypted,
  receiveUpload,
  relativeStoragePath,
  requireStorage,
  storageUnavailable,
  toStoredFile,
  verifyLink,
} from '../../lib/storage.js';
import * as repo from './files.repo.js';
import { purposeRule, type FilePurpose } from './purposes.js';

/** Encrypted files above this size are decrypted as a stream (SOS videos), not in memory. */
const STREAM_DECRYPT_ABOVE_BYTES = 10 * 1024 * 1024;

/**
 * The byte routes behind uploadUrl / download links. The signed `token` is the credential, so
 * there's no bearer token; any Authorization header is ignored.
 */

const SAFE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/3gpp': '3gp',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
};

const notFound = () => AppError.notFound('File not found.');

async function storedFile(fileId: string): Promise<repo.FileRow> {
  const file = await repo.findLiveFile(db, fileId);
  if (!file) throw notFound();
  return file;
}

/** PUT /v1/files/:id/content?token= : the upload step. */
export async function putContent(req: Request, res: Response, fileId: string, token?: string) {
  const settings = requireStorage();
  verifyLink(settings.secret, 'put', fileId, token);
  const file = await storedFile(fileId);
  if (file.upload_status === 'uploaded') {
    throw AppError.conflict('UPLOAD_ALREADY_COMPLETE', 'This upload is already complete.');
  }

  const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== file.mime) {
    throw AppError.validation([
      {
        location: 'headers',
        path: 'Content-Type',
        message: `Must be ${file.mime}, as declared.`,
        code: 'custom',
      },
    ]);
  }
  const length = req.headers['content-length'];
  if (length !== undefined && Number(length) !== Number(file.size_bytes)) {
    throw AppError.validation([
      {
        location: 'headers',
        path: 'Content-Length',
        message: `Must be ${file.size_bytes}, as declared.`,
        code: 'custom',
      },
    ]);
  }
  const free = await diskSpace.freeBytes(settings.dir).catch(() => 0);
  if (free - Number(file.size_bytes) < settings.minFreeBytes) {
    throw storageUnavailable('Storage is full right now. Please try again later.');
  }

  // Photos (SOS): GPS / device metadata is blanked on the way in (same length, so the declared
  // size still holds; the SHA-256 is checked on the bytes as sent).
  const rule = purposeRule(file.purpose as FilePurpose);
  const rewrite = rule.stripMetadata ? stripImageMetadata(file.mime) : undefined;
  await receiveUpload(toStoredFile(file), req, rewrite);
  res.status(200).end();
}

/** GET /v1/files/:id/content?token= : download (Range supported, except for encrypted files). */
export async function getContent(_req: Request, res: Response, fileId: string, token?: string) {
  const settings = requireStorage();
  const exp = verifyLink(settings.secret, 'get', fileId, token);
  const file = await storedFile(fileId);
  if (file.upload_status !== 'uploaded') throw notFound();
  if (file.scan_status === 'infected') {
    throw AppError.forbidden('This file was flagged by the virus scan.', 'FILE_INFECTED');
  }

  const ext = SAFE_EXT[file.mime] ?? 'bin';
  res.setHeader('Content-Type', file.mime);
  res.setHeader('Content-Disposition', `inline; filename="${file.purpose}-${file.id}.${ext}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Mobile apps and the admin console may embed these from another origin.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  const maxAge = Math.max(0, Math.min(exp - Math.floor(Date.now() / 1000), fileTtls.avatar * 2));
  res.setHeader(
    'Cache-Control',
    file.purpose === 'avatar' ? `private, max-age=${maxAge}` : 'private, no-store',
  );

  const stored = toStoredFile(file);
  if (stored.encrypted && Number(file.size_bytes) > STREAM_DECRYPT_ABOVE_BYTES) {
    const { size, stream } = await openDecryptedStream(stored);
    res.setHeader('Accept-Ranges', 'none');
    res.setHeader('Content-Length', String(size));
    res.status(200);
    await pipeline(stream, res).catch(() => {
      res.destroy(); // a changed file or a client gone mid-stream: cut the response off
    });
    return;
  }
  if (stored.encrypted) {
    // Decrypt and verify the auth tag BEFORE sending any byte. No Range for encrypted files.
    const plain = await readDecrypted(stored);
    res.setHeader('Accept-Ranges', 'none');
    res.setHeader('Content-Length', String(plain.length));
    res.status(200).end(plain);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    res.sendFile(
      relativeStoragePath(settings.dir, stored),
      { root: settings.dir, dotfiles: 'deny', cacheControl: false, acceptRanges: true },
      (err) => {
        if (!err) return resolve();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(notFound());
        if (res.headersSent) return resolve(); // client went away mid-stream
        const status = (err as { status?: number }).status;
        if (status === 416 || status === 412) {
          // Unsatisfiable Range / failed precondition: `send` already set Content-Range.
          res.removeHeader('Content-Disposition');
          res.status(status).end();
          return resolve();
        }
        reject(err);
      },
    );
  });
}

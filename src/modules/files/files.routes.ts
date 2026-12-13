import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as c from './files.controller.js';
import * as s from './files.schemas.js';

/**
 * Mounted at /v1/files. Both roles; per-purpose role rules live in purposes.ts.
 * Ownership: every :id route only acts on the caller's own files (others get 404), except
 * downloading a profile photo.
 */
export const filesRouter = Router();

filesRouter.post(
  '/uploads',
  authenticate(),
  allow('any'),
  rateLimit({ name: 'files-upload', limit: 60, windowSec: 60, key: (req) => req.auth?.userId }),
  validate({ body: s.createUploadBody }),
  idempotency(),
  asyncHandler(c.createUpload),
);
filesRouter.post(
  '/:id/complete',
  authenticate(),
  allow('any'),
  validate({ params: s.fileParams }),
  asyncHandler(c.completeUpload),
);
filesRouter.get(
  '/:id/url',
  authenticate(),
  allow('any'),
  validate({ params: s.fileParams }),
  asyncHandler(c.getDownloadUrl),
);
// Byte routes behind uploadUrl / download links: the signed ?token= is the credential (no bearer token).
filesRouter.put(
  '/:id/content',
  rateLimit({ name: 'files-put', limit: 120, windowSec: 60 }),
  validate({ params: s.fileParams, query: s.contentQuery }),
  asyncHandler(c.putContent),
);
filesRouter.get(
  '/:id/content',
  rateLimit({ name: 'files-get', limit: 600, windowSec: 60 }),
  validate({ params: s.fileParams, query: s.contentQuery }),
  asyncHandler(c.getContent),
);
filesRouter.delete(
  '/:id',
  authenticate(),
  allow('any'),
  validate({ params: s.fileParams }),
  asyncHandler(c.deleteFile),
);

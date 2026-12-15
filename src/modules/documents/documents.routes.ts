import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as c from './documents.controller.js';
import * as s from './documents.schemas.js';

/**
 * Mounted at /v1/documents (spec-v1 §8.4, the vault). Advocates only (client → 403; clients read
 * shared documents through Module 15). Owner only: another advocate's document → 404.
 * Download with GET /v1/files/{fileId}/url.
 */
export const documentsRouter = Router();

documentsRouter.get(
  '/',
  authenticate(),
  allow(['advocate']),
  validate({ query: s.listDocumentsQuery }),
  asyncHandler(c.listDocuments),
);
documentsRouter.post(
  '/',
  authenticate(),
  allow(['advocate']),
  validate({ body: s.createDocumentBody }),
  idempotency(),
  asyncHandler(c.createDocument),
);
documentsRouter.patch(
  '/:id',
  authenticate(),
  allow(['advocate']),
  validate({ params: s.documentParams, body: s.patchDocumentBody }),
  asyncHandler(c.patchDocument),
);
documentsRouter.delete(
  '/:id',
  authenticate(),
  allow(['advocate']),
  validate({ params: s.documentParams }),
  asyncHandler(c.deleteDocument),
);

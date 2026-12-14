import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as c from './courts.controller.js';
import { listCourtsQuery } from './courts.schemas.js';

/** Mounted at /v1/courts. Read-only directory; any signed-in role. */
export const courtsRouter = Router();

courtsRouter.get(
  '/',
  authenticate(),
  allow('any'),
  validate({ query: listCourtsQuery }),
  asyncHandler(c.listCourts),
);

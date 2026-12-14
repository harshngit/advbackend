import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as c from './advocates.controller.js';
import { patchAdvocateMeBody } from './advocates.schemas.js';

/**
 * Mounted at /v1/advocates/me (spec-v1 §6.2). Advocates only (clients → 403), any verification
 * status. Ownership is implicit: only the caller's own profile is read or written. Middleware is
 * per route, so /v1/advocates/me/verification and /digital-id are not affected.
 */
export const advocateMeRouter = Router();

advocateMeRouter.get('/', authenticate(), allow(['advocate']), asyncHandler(c.getMyProfile));
advocateMeRouter.patch(
  '/',
  authenticate(),
  allow(['advocate']),
  validate({ body: patchAdvocateMeBody }),
  asyncHandler(c.patchMyProfile),
);

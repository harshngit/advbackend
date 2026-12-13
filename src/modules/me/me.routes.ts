import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as c from './me.controller.js';
import * as s from './me.schemas.js';

/**
 * Mounted at /v1/me next to the auth module's /me routes (DELETE /, PUT /devices/:deviceId).
 * Both roles may use it; ownership is implicit: it only ever reads or writes the caller.
 */
export const meRouter = Router();

meRouter.get('/', authenticate(), allow('any'), asyncHandler(c.getMe));
meRouter.patch(
  '/',
  authenticate(),
  allow('any'),
  validate({ body: s.patchMeBody }),
  asyncHandler(c.patchMe),
);

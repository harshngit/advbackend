import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as c from './digital-id.controller.js';
import { qrTokenParams } from './digital-id.schemas.js';

/** Mounted at /v1/advocates/me/digital-id: verified advocates only (else 403 ADVOCATE_NOT_VERIFIED). */
export const myDigitalIdRouter = Router();
myDigitalIdRouter.get(
  '/',
  authenticate(),
  allow(['advocate'], { verified: true }),
  asyncHandler(c.getMine),
);

/** Mounted at /v1/public/verify: no sign-in; rate limited; no private data. */
export const publicVerifyRouter = Router();
publicVerifyRouter.get(
  '/:qrToken',
  validate({ params: qrTokenParams }),
  asyncHandler(c.verifyJson),
);

/** Mounted at /v (outside /v1): the HTML page the QR code opens. */
export const verifyPageRouter = Router();
verifyPageRouter.get('/:qrToken', asyncHandler(c.verifyPage));

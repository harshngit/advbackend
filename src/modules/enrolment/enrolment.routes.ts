import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as c from './enrolment.controller.js';
import * as s from './enrolment.schemas.js';

/**
 * Mounted at /v1/advocates/me/verification (spec-v1 §6.3). Advocates only (clients → 403), any
 * verification status (the service decides what can still be edited). Ownership is implicit: these
 * routes only touch the caller's own enrolment; files must be the caller's own uploads.
 */
export const enrolmentRouter = Router();

enrolmentRouter.use(authenticate(), allow(['advocate']));

enrolmentRouter.get('/', asyncHandler(c.getVerification));
enrolmentRouter.put('/photo', validate({ body: s.photoBody }), asyncHandler(c.putPhoto));
enrolmentRouter.put('/details', validate({ body: s.detailsBody }), asyncHandler(c.putDetails));
enrolmentRouter.put(
  '/certificate',
  validate({ body: s.certificateBody }),
  asyncHandler(c.putCertificate),
);
enrolmentRouter.put('/id-card', validate({ body: s.idCardBody }), asyncHandler(c.putIdCard));
enrolmentRouter.post('/submit', idempotency(), asyncHandler(c.submit));

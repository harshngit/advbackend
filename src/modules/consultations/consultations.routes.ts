import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as c from './consultations.controller.js';
import * as s from './consultations.schemas.js';

/**
 * Mounted at /v1/consultations (Module 15a, plans/15-consultations.md).
 *  - client: create (Idempotency-Key), confirm, withdraw;
 *  - verified advocate: accept, propose, decline (unverified → 403 ADVOCATE_NOT_VERIFIED);
 *  - both: list + get their own side.
 * Wrong role → 403. Not yours, or blocked either way → 404.
 */
export const consultationsRouter = Router();

const client = allow(['client']);
const advocate = allow(['advocate'], { verified: true });
const both = allow(['client', 'advocate']);
/** 15b actions either side takes: a client, or a VERIFIED advocate. */
const party: RequestHandler = (req, res, next) => {
  if (req.auth?.role === 'advocate') return advocate(req, res, next);
  return both(req, res, next);
};
const route = (guard: RequestHandler, schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  guard,
  validate(schemas),
  ...rest,
];
const byId = { params: s.consultationParams };

consultationsRouter.post(
  '/',
  route(client, { body: s.createConsultationBody }, idempotency(), asyncHandler(c.create)),
);
consultationsRouter.get(
  '/',
  route(both, { query: s.listConsultationsQuery }, asyncHandler(c.list)),
);
consultationsRouter.get('/:id', route(both, byId, asyncHandler(c.get)));
consultationsRouter.post(
  '/:id/accept',
  route(advocate, { ...byId, body: s.acceptBody }, asyncHandler(c.accept)),
);
consultationsRouter.post(
  '/:id/propose',
  route(advocate, { ...byId, body: s.proposeBody }, asyncHandler(c.propose)),
);
consultationsRouter.post(
  '/:id/decline',
  route(advocate, { ...byId, body: s.declineBody }, asyncHandler(c.decline)),
);
consultationsRouter.post(
  '/:id/confirm',
  route(client, { ...byId, body: s.confirmBody }, asyncHandler(c.confirm)),
);
consultationsRouter.post(
  '/:id/withdraw',
  route(client, { ...byId, body: s.withdrawBody }, asyncHandler(c.withdraw)),
);

// 15b: booked consultations.
consultationsRouter.post(
  '/:id/reschedule',
  route(party, { ...byId, body: s.rescheduleBody }, asyncHandler(c.reschedule)),
);
consultationsRouter.post(
  '/:id/reschedule/confirm',
  route(party, { ...byId, body: s.emptyBody }, asyncHandler(c.confirmReschedule)),
);
consultationsRouter.post(
  '/:id/reschedule/reject',
  route(party, { ...byId, body: s.emptyBody }, asyncHandler(c.rejectReschedule)),
);
consultationsRouter.post(
  '/:id/cancel',
  route(party, { ...byId, body: s.cancelBody }, asyncHandler(c.cancel)),
);
consultationsRouter.post(
  '/:id/complete',
  route(advocate, { ...byId, body: s.emptyBody }, asyncHandler(c.complete)),
);
consultationsRouter.post(
  '/:id/no-show',
  route(advocate, { ...byId, body: s.emptyBody }, asyncHandler(c.noShow)),
);

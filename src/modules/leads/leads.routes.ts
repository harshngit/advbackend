import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as c from './leads.controller.js';
import * as s from './leads.schemas.js';

/**
 * Mounted at /v1/leads (spec-v2 §5, plans/12-leads.md). Verified advocates only (client → 403,
 * unverified advocate → 403 ADVOCATE_NOT_VERIFIED). Owner only: another advocate's lead → 404.
 * Creates accept Idempotency-Key.
 */
export const leadsRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate'], { verified: true }),
  validate(schemas),
  ...rest,
];
const create = (schemas: RequestSchemas, handler: RequestHandler) =>
  route(schemas, idempotency(), handler);
const byId = { params: s.leadParams };

leadsRouter.get('/', route({ query: s.listLeadsQuery }, asyncHandler(c.listLeads)));
leadsRouter.get('/summary', route({}, asyncHandler(c.getSummary)));
leadsRouter.post('/', create({ body: s.createLeadBody }, asyncHandler(c.createLead)));
leadsRouter.get('/:id', route(byId, asyncHandler(c.getLead)));
leadsRouter.patch('/:id', route({ ...byId, body: s.patchLeadBody }, asyncHandler(c.patchLead)));
leadsRouter.delete('/:id', route(byId, asyncHandler(c.deleteLead)));
leadsRouter.post('/:id/restore', route(byId, asyncHandler(c.restoreLead)));
leadsRouter.post('/:id/stage', route({ ...byId, body: s.stageBody }, asyncHandler(c.setStage)));
leadsRouter.post(
  '/:id/activities',
  route({ ...byId, body: s.activityBody }, asyncHandler(c.logActivity)),
);
leadsRouter.post(
  '/:id/consultation',
  create({ ...byId, body: s.consultationBody }, asyncHandler(c.bookConsultation)),
);
leadsRouter.post('/:id/quote', route({ ...byId, body: s.quoteBody }, asyncHandler(c.quote)));
leadsRouter.post('/:id/convert', create({ ...byId, body: s.convertBody }, asyncHandler(c.convert)));
leadsRouter.post(
  '/:id/reminder',
  route({ ...byId, body: s.reminderBody }, asyncHandler(c.setReminder)),
);
leadsRouter.post('/:id/refer', create({ ...byId, body: s.referBody }, asyncHandler(c.refer)));

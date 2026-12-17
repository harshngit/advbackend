import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as c from './cases.controller.js';
import * as s from './cases.schemas.js';

/**
 * Mounted at /v1/cases (spec-v1 §8.1). Advocates only, verified or not (client → 403). Ownership
 * in the services: another advocate's case, or a deleted one, → 404. Creates accept Idempotency-Key.
 */
export const casesRouter = Router();

const guard = [authenticate(), allow(['advocate'])];
const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  ...guard,
  validate(schemas),
  ...rest,
];
const create = (schemas: RequestSchemas, handler: RequestHandler) =>
  route(schemas, idempotency(), handler);

casesRouter.get('/', route({ query: s.listCasesQuery }, asyncHandler(c.listCases)));
casesRouter.post('/', create({ body: s.createCaseBody }, asyncHandler(c.createCase)));
casesRouter.get('/:id', route({ params: s.caseParams }, asyncHandler(c.getCase)));
casesRouter.patch(
  '/:id',
  route({ params: s.caseParams, body: s.patchCaseBody }, asyncHandler(c.patchCase)),
);
casesRouter.delete('/:id', route({ params: s.caseParams }, asyncHandler(c.deleteCase)));
casesRouter.delete(
  '/:id/client-link',
  route({ params: s.caseParams }, asyncHandler(c.unlinkClient)),
);
casesRouter.post('/:id/restore', route({ params: s.caseParams }, asyncHandler(c.restoreCase)));

// Hearings
casesRouter.get(
  '/:id/hearings',
  route({ params: s.caseParams, query: s.listHearingsQuery }, asyncHandler(c.listHearings)),
);
casesRouter.post(
  '/:id/hearings',
  create({ params: s.caseParams, body: s.createHearingBody }, asyncHandler(c.createHearing)),
);
casesRouter.patch(
  '/:id/hearings/:hid',
  route({ params: s.hearingParams, body: s.patchHearingBody }, asyncHandler(c.patchHearing)),
);
casesRouter.delete(
  '/:id/hearings/:hid',
  route({ params: s.hearingParams }, asyncHandler(c.deleteHearing)),
);

// Case notes
casesRouter.get(
  '/:id/notes',
  route({ params: s.caseParams, query: s.pageQuery }, asyncHandler(c.listNotes)),
);
casesRouter.post(
  '/:id/notes',
  create({ params: s.caseParams, body: s.createNoteBody }, asyncHandler(c.createNote)),
);
casesRouter.patch(
  '/:id/notes/:nid',
  route({ params: s.noteParams, body: s.patchNoteBody }, asyncHandler(c.patchNote)),
);
casesRouter.delete('/:id/notes/:nid', route({ params: s.noteParams }, asyncHandler(c.deleteNote)));

// Fees
casesRouter.get(
  '/:id/fees',
  route({ params: s.caseParams, query: s.pageQuery }, asyncHandler(c.listFees)),
);
casesRouter.post(
  '/:id/fees',
  create({ params: s.caseParams, body: s.createFeeBody }, asyncHandler(c.createFee)),
);
casesRouter.patch(
  '/:id/fees/:fid',
  route({ params: s.feeParams, body: s.patchFeeBody }, asyncHandler(c.patchFee)),
);
casesRouter.delete('/:id/fees/:fid', route({ params: s.feeParams }, asyncHandler(c.deleteFee)));

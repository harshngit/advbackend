import express, { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import { importQuery } from '../courts/courts.admin.schemas.js';
import * as c from './limitation.controller.js';
import * as s from './limitation.schemas.js';

/**
 * Mounted at /v1/limitation (spec-v1 §8.3, plans/08-limitation.md). Advocates only, verified or
 * not (client → 403). Saved calculations are owner only (another advocate's → 404).
 */
export const limitationRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate']),
  validate(schemas),
  ...rest,
];

limitationRouter.get('/rules', route({ query: s.rulesQuery }, asyncHandler(c.listRules)));
limitationRouter.post('/calculate', route({ body: s.calculateBody }, asyncHandler(c.calculate)));
limitationRouter.post(
  '/calculations',
  route({ body: s.saveCalcBody }, idempotency(), asyncHandler(c.saveCalc)),
);
limitationRouter.get(
  '/calculations',
  route({ query: s.listCalcsQuery }, asyncHandler(c.listCalcs)),
);
limitationRouter.get('/calculations/:id', route({ params: s.calcParams }, asyncHandler(c.getCalc)));
limitationRouter.patch(
  '/calculations/:id',
  route({ params: s.calcParams, body: s.patchCalcBody }, asyncHandler(c.patchCalc)),
);
limitationRouter.delete(
  '/calculations/:id',
  route({ params: s.calcParams }, asyncHandler(c.deleteCalc)),
);

/**
 * Rule management inside the admin router (/v1/admin, behind the admin IP allow-list).
 * Moderators and supers create / edit / import drafts; only a super approves. Audited.
 */
export const adminLimitationRouter = Router();

const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const csv = express.text({ type: ['text/csv', 'text/plain'], limit: '2mb' });

adminLimitationRouter.get(
  '/limitation-rules',
  ...editors,
  validate({ query: s.adminRulesQuery }),
  asyncHandler(c.adminListRules),
);
adminLimitationRouter.post(
  '/limitation-rules',
  ...editors,
  validate({ body: s.createRuleBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.adminCreateRule),
);
adminLimitationRouter.post(
  '/limitation-rules/import',
  ...editors,
  csv,
  validate({ query: importQuery }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.adminImportRules),
);
adminLimitationRouter.get(
  '/limitation-rules/:id',
  ...editors,
  validate({ params: s.ruleParams }),
  asyncHandler(c.adminGetRule),
);
adminLimitationRouter.patch(
  '/limitation-rules/:id',
  ...editors,
  validate({ params: s.ruleParams, body: s.patchRuleBody }),
  asyncHandler(c.adminPatchRule),
);
adminLimitationRouter.post(
  '/limitation-rules/:id/approve',
  authenticateAdmin(),
  allowAdmin(['super']),
  validate({ params: s.ruleParams }),
  asyncHandler(c.adminApproveRule),
);

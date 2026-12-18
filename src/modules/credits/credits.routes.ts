import { Router, type Request, type Response } from 'express';
import { AppError } from '../../lib/errors.js';
import { asyncHandler, sendList, sendResource } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin, requireAdmin } from '../../middleware/adminAuth.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as s from './credits.schemas.js';
import * as credits from './credits.service.js';

/** Mounted at /v1/credits (plans/15d-open-requests.md). Verified advocates; own wallet only. */
export const creditsRouter = Router();
const verified = [authenticate(), allow(['advocate'], { verified: true })];

creditsRouter.get(
  '/',
  ...verified,
  asyncHandler(async (req: Request, res: Response) =>
    sendResource(res, await credits.getWallet(requireAuth(req).userId)),
  ),
);
creditsRouter.get(
  '/ledger',
  ...verified,
  validate({ query: s.ledgerQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as s.LedgerQuery;
    const out = await credits.listLedger(requireAuth(req).userId, q);
    sendList(res, out.items, out.nextCursor);
  }),
);

/** Mounted by the admin router at /v1/admin: super only, audited. */
export const adminCreditsRouter = Router();
const superOnly = [authenticateAdmin(), allowAdmin(['super'])];
const actor = (req: Request) => ({ adminId: requireAdmin(req).adminId, ip: req.ip ?? null });

adminCreditsRouter.get(
  '/advocates/:id/credits',
  ...superOnly,
  validate({ params: s.adjustParams, query: s.ledgerQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const q = req.query as unknown as s.LedgerQuery;
    sendResource(res, await credits.viewForAdmin(req.params.id!, q, actor(req)));
  }),
);
adminCreditsRouter.post(
  '/advocates/:id/credits',
  ...superOnly,
  validate({ params: s.adjustParams, body: s.adjustBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(async (req: Request, res: Response) => {
    const key = req.get('idempotency-key');
    if (!key) {
      throw AppError.validation([
        {
          location: 'headers',
          path: 'Idempotency-Key',
          message: 'Send an Idempotency-Key, so a repeat never changes the credits twice.',
          code: 'custom',
        },
      ]);
    }
    sendResource(
      res,
      await credits.adjust(req.params.id!, req.body as s.AdjustBody, key, actor(req)),
    );
  }),
);

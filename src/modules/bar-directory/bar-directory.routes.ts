import { Router, type Request, type Response } from 'express';
import { asyncHandler, sendList } from '../../lib/http.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as s from './bar-directory.schemas.js';
import * as dir from './bar-directory.service.js';

/** Mounted at /v1/bar-directory (Module 20b). Advocates only: a client → 403. */
export const barDirectoryRouter = Router();
const advocates = [authenticate(), allow(['advocate'])];

barDirectoryRouter.get(
  '/courts',
  ...advocates,
  validate({ query: s.courtsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await dir.listCourts(
      requireAuth(req).userId,
      req.query as unknown as s.CourtsQuery,
    );
    sendList(res, out.items, out.nextCursor);
  }),
);
barDirectoryRouter.get(
  '/courts/:courtId/advocates',
  ...advocates,
  validate({ params: s.courtParams, query: s.advocatesQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await dir.listCourtAdvocates(
      requireAuth(req).userId,
      req.params.courtId!,
      req.query as unknown as s.AdvocatesQuery,
    );
    sendList(res, out.items, out.nextCursor);
  }),
);

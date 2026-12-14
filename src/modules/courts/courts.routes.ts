import { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as c from './courts.controller.js';
import {
  courtHolidaysQuery,
  courtIdParams,
  holidaysQuery,
  listCourtsQuery,
} from './courts.schemas.js';

/** Mounted at /v1/courts. Read-only directory; any signed-in role. */
export const courtsRouter = Router();

courtsRouter.get(
  '/',
  authenticate(),
  allow('any'),
  validate({ query: listCourtsQuery }),
  asyncHandler(c.listCourts),
);
courtsRouter.get(
  '/:id',
  authenticate(),
  allow('any'),
  validate({ params: courtIdParams }),
  asyncHandler(c.getCourt),
);
courtsRouter.get(
  '/:id/holidays',
  authenticate(),
  allow('any'),
  validate({ params: courtIdParams, query: courtHolidaysQuery }),
  asyncHandler(c.courtHolidays),
);

/** Mounted at /v1/holidays. Any signed-in role. */
export const holidaysRouter = Router();

holidaysRouter.get(
  '/',
  authenticate(),
  allow('any'),
  validate({ query: holidaysQuery }),
  asyncHandler(c.holidays),
);

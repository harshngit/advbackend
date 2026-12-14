import express, { Router } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allowAdmin, authenticateAdmin } from '../../middleware/adminAuth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import * as c from './courts.admin.controller.js';
import * as s from './courts.admin.schemas.js';
import { courtIdParams } from './courts.schemas.js';

/**
 * Court directory + holiday maintenance, mounted inside the admin router (/v1/admin, behind the
 * admin IP allow-list). Roles: super and moderator. Every write is audit-logged; creates and
 * imports accept an Idempotency-Key.
 */
export const adminCourtsRouter = Router();

const editors = [authenticateAdmin(), allowAdmin(['moderator', 'super'])];
const csv = express.text({ type: ['text/csv', 'text/plain'], limit: '2mb' });

adminCourtsRouter.get(
  '/courts',
  ...editors,
  validate({ query: s.adminCourtsQuery }),
  asyncHandler(c.listCourts),
);
adminCourtsRouter.post(
  '/courts',
  ...editors,
  validate({ body: s.createCourtBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.createCourt),
);
adminCourtsRouter.post(
  '/courts/import',
  ...editors,
  csv,
  validate({ query: s.importQuery }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.importCourts),
);
adminCourtsRouter.get(
  '/courts/:id',
  ...editors,
  validate({ params: courtIdParams }),
  asyncHandler(c.getCourt),
);
adminCourtsRouter.patch(
  '/courts/:id',
  ...editors,
  validate({ params: courtIdParams, body: s.updateCourtBody }),
  asyncHandler(c.updateCourt),
);

adminCourtsRouter.get(
  '/court-holidays',
  ...editors,
  validate({ query: s.adminHolidaysQuery }),
  asyncHandler(c.listHolidays),
);
adminCourtsRouter.post(
  '/court-holidays',
  ...editors,
  validate({ body: s.createHolidayBody }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.createHoliday),
);
adminCourtsRouter.post(
  '/court-holidays/import',
  ...editors,
  csv,
  validate({ query: s.importQuery }),
  idempotency({ scope: 'admin' }),
  asyncHandler(c.importHolidays),
);
adminCourtsRouter.delete(
  '/court-holidays/:id',
  ...editors,
  validate({ params: s.holidayIdParams }),
  asyncHandler(c.deleteHoliday),
);

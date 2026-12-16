import { Router } from 'express';
import { NEARBY } from '../../config/nearby.js';
import { asyncHandler } from '../../lib/http.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import * as c from './advocates.controller.js';
import { patchAdvocateMeBody } from './advocates.schemas.js';
import * as n from './nearby.controller.js';
import {
  idParams,
  nearbyQuery,
  profileQuery,
  putAvailabilityBody,
  putLocationBody,
  searchQuery,
} from './nearby.schemas.js';

/**
 * Mounted at /v1/advocates/me (spec-v1 §6.2). Advocates only (clients → 403), any verification
 * status. Ownership is implicit: only the caller's own profile is read or written. Middleware is
 * per route, so /v1/advocates/me/verification and /digital-id are not affected.
 */
export const advocateMeRouter = Router();

const byUser = (name: string, limit: number) =>
  rateLimit({ name, limit, windowSec: 60, key: (req) => req.auth?.userId });

advocateMeRouter.get('/', authenticate(), allow(['advocate']), asyncHandler(c.getMyProfile));
advocateMeRouter.patch(
  '/',
  authenticate(),
  allow(['advocate']),
  validate({ body: patchAdvocateMeBody }),
  asyncHandler(c.patchMyProfile),
);
advocateMeRouter.put(
  '/location',
  authenticate(),
  allow(['advocate'], { verified: true }),
  byUser('adv-location', NEARBY.locationPerMinute),
  validate({ body: putLocationBody }),
  asyncHandler(n.putLocation),
);
advocateMeRouter.get(
  '/availability',
  authenticate(),
  allow(['advocate'], { verified: true }),
  asyncHandler(n.getAvailability),
);
advocateMeRouter.put(
  '/availability',
  authenticate(),
  allow(['advocate'], { verified: true }),
  validate({ body: putAvailabilityBody }),
  asyncHandler(n.putAvailability),
);

/**
 * Mounted at /v1/advocates (after /me routers). Any signed-in user (client or advocate). Only
 * verified, active, not-blocked advocates are ever listed; never the caller.
 */
export const advocatesRouter = Router();

advocatesRouter.get(
  '/nearby',
  authenticate(),
  allow('any'),
  byUser('adv-search', NEARBY.searchPerMinute),
  validate({ query: nearbyQuery }),
  asyncHandler(n.nearby),
);
advocatesRouter.get(
  '/search',
  authenticate(),
  allow('any'),
  byUser('adv-search', NEARBY.searchPerMinute),
  validate({ query: searchQuery }),
  asyncHandler(n.search),
);
advocatesRouter.get(
  '/:id',
  authenticate(),
  allow('any'),
  validate({ params: idParams, query: profileQuery }),
  asyncHandler(n.profile),
);

import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as c from './notifications.controller.js';
import * as s from './notifications.schemas.js';

/**
 * Mounted at /v1/notifications (plans/09-notifications.md §6). Any signed-in app user (client or
 * advocate); every route only sees the caller's own rows. No creates here (rows come from
 * notify()), so no Idempotency-Key; mark-read and the prefs PUT are safe to repeat.
 * The push token is registered with PUT /v1/me/devices/{deviceId}.
 */
export const notificationsRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['client', 'advocate']),
  validate(schemas),
  ...rest,
];

notificationsRouter.get('/', route({ query: s.listQuery }, asyncHandler(c.list)));
notificationsRouter.get('/unread-count', route({}, asyncHandler(c.unreadCount)));
notificationsRouter.post('/read', route({ body: s.readBody }, asyncHandler(c.markRead)));
notificationsRouter.get('/prefs', route({}, asyncHandler(c.getPrefs)));
notificationsRouter.put('/prefs', route({ body: s.prefsBody }, asyncHandler(c.putPrefs)));

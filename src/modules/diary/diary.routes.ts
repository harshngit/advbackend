import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as c from './diary.controller.js';
import * as s from './diary.schemas.js';

/**
 * Mounted at /v1/diary (spec-v1 §8.2, plans/07-diary.md). Advocates only, verified or not
 * (client → 403). Owner only: another advocate's event → 404. POST accepts Idempotency-Key.
 */
export const diaryRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate']),
  validate(schemas),
  ...rest,
];

diaryRouter.get('/', route({ query: s.diaryQuery }, asyncHandler(c.getDiary)));
diaryRouter.get('/today', route({}, asyncHandler(c.getToday)));
diaryRouter.post(
  '/events',
  route({ body: s.createEventBody }, idempotency(), asyncHandler(c.createEvent)),
);
diaryRouter.get('/events/:id', route({ params: s.eventParams }, asyncHandler(c.getEvent)));
diaryRouter.patch(
  '/events/:id',
  route({ params: s.eventParams, body: s.patchEventBody }, asyncHandler(c.patchEvent)),
);
diaryRouter.delete('/events/:id', route({ params: s.eventParams }, asyncHandler(c.deleteEvent)));

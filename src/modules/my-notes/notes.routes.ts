import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../lib/http.js';
import { allow, authenticate } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as c from './notes.controller.js';
import * as s from './notes.schemas.js';

/**
 * Mounted at /v1/notes (spec-v2 §6, plans/13-my-notes.md). Advocates only, verified or not
 * (client → 403). Owner only: another advocate's note → 404. POST / accepts Idempotency-Key.
 */
export const notesRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate']),
  validate(schemas),
  ...rest,
];
const byId = { params: s.noteParams };

notesRouter.get('/', route({ query: s.listNotesQuery }, asyncHandler(c.listNotes)));
notesRouter.post('/', route({ body: s.createNoteBody }, idempotency(), asyncHandler(c.createNote)));
notesRouter.get('/:id', route(byId, asyncHandler(c.getNote)));
notesRouter.patch('/:id', route({ ...byId, body: s.patchNoteBody }, asyncHandler(c.patchNote)));
notesRouter.delete('/:id', route(byId, asyncHandler(c.deleteNote)));
notesRouter.post('/:id/restore', route(byId, asyncHandler(c.restoreNote)));
notesRouter.post(
  '/:id/reminder',
  route({ ...byId, body: s.reminderBody }, asyncHandler(c.setReminder)),
);
notesRouter.put('/:id/voice', route({ ...byId, body: s.voiceBody }, asyncHandler(c.setVoice)));

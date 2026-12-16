import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type {
  CreateNoteBody,
  ListNotesQuery,
  PatchNoteBody,
  ReminderBody,
  VoiceBody,
} from './notes.schemas.js';
import * as notes from './notes.service.js';

/** validate() has already replaced params / query / body with the parsed values. */
const uid = (req: Request) => requireAuth(req).userId;
type IdReq<B = unknown> = Request<{ id: string }, unknown, B>;

export async function listNotes(req: Request, res: Response) {
  const page = await notes.listNotes(uid(req), req.query as unknown as ListNotesQuery);
  sendList(res, page.items, page.nextCursor);
}

export async function createNote(
  req: Request<Record<string, string>, unknown, CreateNoteBody>,
  res: Response,
) {
  sendResource(res, await notes.createNote(uid(req), req.body), 201);
}

export async function getNote(req: IdReq, res: Response) {
  sendResource(res, await notes.getNote(uid(req), req.params.id));
}

export async function patchNote(req: IdReq<PatchNoteBody>, res: Response) {
  sendResource(res, await notes.patchNote(uid(req), req.params.id, req.body));
}

export async function deleteNote(req: IdReq, res: Response) {
  await notes.deleteNote(uid(req), req.params.id);
  sendNoContent(res);
}

export async function restoreNote(req: IdReq, res: Response) {
  sendResource(res, await notes.restoreNote(uid(req), req.params.id));
}

export async function setReminder(req: IdReq<ReminderBody>, res: Response) {
  sendResource(res, await notes.setReminder(uid(req), req.params.id, req.body));
}

export async function setVoice(req: IdReq<VoiceBody>, res: Response) {
  sendResource(res, await notes.setVoice(uid(req), req.params.id, req.body));
}

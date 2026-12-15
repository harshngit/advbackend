import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { CreateEventBody, DiaryQuery, PatchEventBody } from './diary.schemas.js';
import * as service from './diary.service.js';

/** validate() has already replaced params / query / body with the parsed values. */
const uid = (req: Request) => requireAuth(req).userId;

export async function getDiary(req: Request, res: Response) {
  const page = await service.getDiary(uid(req), req.query as unknown as DiaryQuery);
  sendList(res, page.items, page.nextCursor);
}

export async function getToday(req: Request, res: Response) {
  sendResource(res, await service.getToday(uid(req)));
}

export async function getEvent(req: Request<{ id: string }>, res: Response) {
  sendResource(res, await service.getEvent(uid(req), req.params.id));
}

export async function createEvent(
  req: Request<Record<string, string>, unknown, CreateEventBody>,
  res: Response,
) {
  sendResource(res, await service.createEvent(uid(req), req.body), 201);
}

export async function patchEvent(
  req: Request<{ id: string }, unknown, PatchEventBody>,
  res: Response,
) {
  sendResource(res, await service.updateEvent(uid(req), req.params.id, req.body));
}

export async function deleteEvent(req: Request<{ id: string }>, res: Response) {
  await service.deleteEvent(uid(req), req.params.id);
  sendNoContent(res);
}

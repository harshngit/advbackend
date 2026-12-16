import type { Request, Response } from 'express';
import { sendList, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { ListQuery, PrefsBody, ReadBody } from './notifications.schemas.js';
import * as service from './notifications.service.js';

/** validate() has already replaced query / body with the parsed values. */

export async function list(req: Request, res: Response) {
  const page = await service.list(requireAuth(req).userId, req.query as unknown as ListQuery);
  sendList(res, page.items, page.nextCursor);
}

export async function unreadCount(req: Request, res: Response) {
  sendResource(res, await service.unreadCount(requireAuth(req).userId));
}

export async function markRead(
  req: Request<Record<string, string>, unknown, ReadBody>,
  res: Response,
) {
  sendResource(res, await service.markRead(requireAuth(req).userId, req.body));
}

export async function getPrefs(req: Request, res: Response) {
  const auth = requireAuth(req);
  sendResource(res, await service.getPrefs(auth.userId, auth.role));
}

export async function putPrefs(
  req: Request<Record<string, string>, unknown, PrefsBody>,
  res: Response,
) {
  const auth = requireAuth(req);
  sendResource(res, await service.putPrefs(auth.userId, auth.role, req.body));
}

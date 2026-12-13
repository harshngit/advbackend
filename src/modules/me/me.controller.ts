import type { Request, Response } from 'express';
import { sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { PatchMeBody } from './me.schemas.js';
import * as service from './me.service.js';

export async function getMe(req: Request, res: Response) {
  sendResource(res, await service.getMe(requireAuth(req).userId));
}

export async function patchMe(
  req: Request<Record<string, string>, unknown, PatchMeBody>,
  res: Response,
) {
  sendResource(res, await service.updateMe(requireAuth(req).userId, req.body));
}

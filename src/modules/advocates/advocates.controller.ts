import type { Request, Response } from 'express';
import { sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { PatchAdvocateMeBody } from './advocates.schemas.js';
import * as service from './advocates.service.js';

export async function getMyProfile(req: Request, res: Response) {
  sendResource(res, await service.getMyProfile(requireAuth(req).userId));
}

export async function patchMyProfile(
  req: Request<Record<string, string>, unknown, PatchAdvocateMeBody>,
  res: Response,
) {
  sendResource(
    res,
    await service.updateMyProfile(requireAuth(req).userId, req.body, req.ip ?? null),
  );
}

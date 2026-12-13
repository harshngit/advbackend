import type { Request, Response } from 'express';
import { sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { CreateUploadBody, FileParams } from './files.schemas.js';
import * as service from './files.service.js';

const caller = (req: Request) => {
  const auth = requireAuth(req);
  return { userId: auth.userId, role: auth.role };
};

export async function createUpload(
  req: Request<Record<string, string>, unknown, CreateUploadBody>,
  res: Response,
) {
  sendResource(res, await service.createUpload(caller(req), req.body), 201);
}

export async function completeUpload(req: Request<FileParams>, res: Response) {
  sendResource(res, await service.completeUpload(caller(req), req.params.id));
}

export async function getDownloadUrl(req: Request<FileParams>, res: Response) {
  sendResource(res, await service.getDownloadUrl(caller(req), req.params.id));
}

export async function deleteFile(req: Request<FileParams>, res: Response) {
  await service.deleteFile(caller(req), req.params.id);
  sendNoContent(res);
}

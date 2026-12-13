import type { Request, Response } from 'express';
import { sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import * as content from './files.content.js';
import type { ContentQuery, CreateUploadBody, FileParams } from './files.schemas.js';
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

/** On an error before the body was read, close the connection instead of draining a big upload. */
export async function putContent(
  req: Request<FileParams, unknown, unknown, ContentQuery>,
  res: Response,
) {
  try {
    await content.putContent(req, res, req.params.id, req.query.token);
  } catch (err) {
    if (!req.complete) res.setHeader('Connection', 'close');
    throw err;
  }
}

export async function getContent(
  req: Request<FileParams, unknown, unknown, ContentQuery>,
  res: Response,
) {
  await content.getContent(req, res, req.params.id, req.query.token);
}

export async function deleteFile(req: Request<FileParams>, res: Response) {
  await service.deleteFile(caller(req), req.params.id);
  sendNoContent(res);
}

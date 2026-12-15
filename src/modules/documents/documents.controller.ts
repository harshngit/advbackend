import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type {
  CreateDocumentBody,
  ListDocumentsQuery,
  PatchDocumentBody,
} from './documents.schemas.js';
import * as service from './documents.service.js';

const caller = (req: Request): service.Caller => ({
  userId: requireAuth(req).userId,
  ip: req.ip ?? null,
});

export async function listDocuments(req: Request, res: Response) {
  const page = await service.listDocuments(caller(req), req.query as unknown as ListDocumentsQuery);
  sendList(res, page.items, page.nextCursor, { folders: page.folders, storage: page.storage });
}

export async function createDocument(
  req: Request<Record<string, string>, unknown, CreateDocumentBody>,
  res: Response,
) {
  sendResource(res, await service.createDocument(caller(req), req.body), 201);
}

export async function patchDocument(
  req: Request<{ id: string }, unknown, PatchDocumentBody>,
  res: Response,
) {
  sendResource(res, await service.updateDocument(caller(req), req.params.id, req.body));
}

export async function deleteDocument(req: Request<{ id: string }>, res: Response) {
  await service.deleteDocument(caller(req), req.params.id);
  sendNoContent(res);
}

import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { ListClientCasesQuery, ListClientDocumentsQuery } from './client.schemas.js';
import * as client from './client.service.js';

/** validate() has already replaced params / query / body with the parsed values. */
const uid = (req: Request) => requireAuth(req).userId;
type IdReq = Request<{ id: string }>;

export async function home(req: Request, res: Response) {
  sendResource(res, await client.home(uid(req)));
}

export async function listCases(req: Request, res: Response) {
  const page = await client.listCases(uid(req), req.query as unknown as ListClientCasesQuery);
  sendList(res, page.items, page.nextCursor);
}

export async function getCase(req: IdReq, res: Response) {
  sendResource(res, await client.getCase(uid(req), req.params.id));
}

export async function caseDocuments(req: IdReq, res: Response) {
  const q = req.query as unknown as Omit<ListClientDocumentsQuery, 'caseId'>;
  const page = await client.listDocuments(uid(req), { ...q, caseId: req.params.id });
  sendList(res, page.items, page.nextCursor);
}

export async function documents(req: Request, res: Response) {
  const page = await client.listDocuments(
    uid(req),
    req.query as unknown as ListClientDocumentsQuery,
  );
  sendList(res, page.items, page.nextCursor);
}

export async function leaveCase(req: IdReq, res: Response) {
  await client.leaveCase({ userId: uid(req), ip: req.ip ?? null }, req.params.id);
  sendNoContent(res);
}

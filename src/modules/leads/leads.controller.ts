import type { Request, Response } from 'express';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type { Caller } from '../cases/cases.service.js';
import type {
  ActivityBody,
  ConsultationBody,
  ConvertBody,
  CreateLeadBody,
  ListLeadsQuery,
  PatchLeadBody,
  QuoteBody,
  ReferBody,
  ReminderBody,
  StageBody,
} from './leads.schemas.js';
import * as leads from './leads.service.js';

/** validate() has already replaced params / query / body with the parsed values. */
const uid = (req: Request) => requireAuth(req).userId;
const caller = (req: Request): Caller => ({ userId: uid(req), ip: req.ip ?? null });
type IdReq<B = unknown> = Request<{ id: string }, unknown, B>;

export async function listLeads(req: Request, res: Response) {
  const page = await leads.listLeads(uid(req), req.query as unknown as ListLeadsQuery);
  sendList(res, page.items, page.nextCursor);
}

export async function getSummary(req: Request, res: Response) {
  sendResource(res, await leads.getSummary(uid(req)));
}

export async function createLead(
  req: Request<Record<string, string>, unknown, CreateLeadBody>,
  res: Response,
) {
  sendResource(res, await leads.createLead(uid(req), req.body), 201);
}

export async function getLead(req: IdReq, res: Response) {
  sendResource(res, await leads.getLead(uid(req), req.params.id));
}

export async function patchLead(req: IdReq<PatchLeadBody>, res: Response) {
  sendResource(res, await leads.patchLead(uid(req), req.params.id, req.body));
}

export async function setStage(req: IdReq<StageBody>, res: Response) {
  sendResource(res, await leads.setStage(uid(req), req.params.id, req.body));
}

export async function logActivity(req: IdReq<ActivityBody>, res: Response) {
  sendResource(res, await leads.logActivity(uid(req), req.params.id, req.body), 201);
}

export async function bookConsultation(req: IdReq<ConsultationBody>, res: Response) {
  sendResource(res, await leads.bookConsultation(uid(req), req.params.id, req.body));
}

export async function quote(req: IdReq<QuoteBody>, res: Response) {
  sendResource(res, await leads.quote(uid(req), req.params.id, req.body));
}

export async function convert(req: IdReq<ConvertBody>, res: Response) {
  sendResource(res, await leads.convert(caller(req), req.params.id, req.body), 201);
}

export async function setReminder(req: IdReq<ReminderBody>, res: Response) {
  sendResource(res, await leads.setReminder(uid(req), req.params.id, req.body));
}

export async function refer(req: IdReq<ReferBody>, res: Response) {
  sendResource(res, await leads.refer(caller(req), req.params.id, req.body));
}

export async function deleteLead(req: IdReq, res: Response) {
  await leads.deleteLead(uid(req), req.params.id);
  sendNoContent(res);
}

export async function restoreLead(req: IdReq, res: Response) {
  sendResource(res, await leads.restoreLead(uid(req), req.params.id));
}

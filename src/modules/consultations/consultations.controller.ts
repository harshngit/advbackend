import type { Request, Response } from 'express';
import { sendList, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type {
  AcceptBody,
  CancelBody,
  RescheduleBody,
  CreateConsultationBody,
  DeclineBody,
  ListConsultationsQuery,
  ProposeBody,
  WithdrawBody,
} from './consultations.schemas.js';
import * as consultations from './consultations.service.js';

/** validate() has already replaced params / query / body with the parsed values. */
const actor = (req: Request): consultations.Actor => {
  const auth = requireAuth(req);
  return { userId: auth.userId, role: auth.role === 'advocate' ? 'advocate' : 'client' };
};
type IdReq<B = unknown> = Request<{ id: string }, unknown, B>;

export async function create(
  req: Request<Record<string, string>, unknown, CreateConsultationBody>,
  res: Response,
) {
  sendResource(res, await consultations.createConsultation(actor(req).userId, req.body), 201);
}

export async function list(req: Request, res: Response) {
  const page = await consultations.listConsultations(
    actor(req),
    req.query as unknown as ListConsultationsQuery,
  );
  sendList(res, page.items, page.nextCursor);
}

export async function get(req: IdReq, res: Response) {
  sendResource(res, await consultations.getConsultation(actor(req), req.params.id));
}

export async function accept(req: IdReq<AcceptBody>, res: Response) {
  sendResource(res, await consultations.accept(actor(req), req.params.id, req.body));
}

export async function propose(req: IdReq<ProposeBody>, res: Response) {
  sendResource(res, await consultations.propose(actor(req), req.params.id, req.body));
}

export async function decline(req: IdReq<DeclineBody>, res: Response) {
  sendResource(res, await consultations.decline(actor(req), req.params.id, req.body));
}

export async function confirm(req: IdReq, res: Response) {
  sendResource(res, await consultations.confirm(actor(req), req.params.id));
}

export async function withdraw(req: IdReq<WithdrawBody>, res: Response) {
  sendResource(res, await consultations.withdraw(actor(req), req.params.id, req.body));
}

export async function reschedule(req: IdReq<RescheduleBody>, res: Response) {
  sendResource(res, await consultations.reschedule(actor(req), req.params.id, req.body));
}

export async function confirmReschedule(req: IdReq, res: Response) {
  sendResource(res, await consultations.confirmReschedule(actor(req), req.params.id));
}

export async function rejectReschedule(req: IdReq, res: Response) {
  sendResource(res, await consultations.rejectReschedule(actor(req), req.params.id));
}

export async function cancel(req: IdReq<CancelBody>, res: Response) {
  sendResource(res, await consultations.cancel(actor(req), req.params.id, req.body));
}

export async function complete(req: IdReq, res: Response) {
  sendResource(res, await consultations.complete(actor(req), req.params.id));
}

export async function noShow(req: IdReq, res: Response) {
  sendResource(res, await consultations.noShow(actor(req), req.params.id));
}

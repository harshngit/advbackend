import type { Request, Response } from 'express';
import { sendList, sendResource } from '../../lib/http.js';
import { requireAdmin } from '../../middleware/adminAuth.js';
import type { AdminActor } from '../enrolment/enrolment.service.js';
import type {
  ApproveBody,
  AuditLogsQuery,
  BulkDeleteUsersBody,
  UsersQuery,
  RejectBody,
  VerificationsQuery,
} from './admin.schemas.js';
import * as service from './admin.service.js';

type Req<P = Record<string, string>, B = unknown, Q = unknown> = Request<P, unknown, B, Q>;

const actorOf = (req: Request<unknown, unknown, unknown, unknown>): AdminActor => {
  const admin = requireAdmin(req as Request);
  return { adminId: admin.adminId, roles: admin.roles, ip: req.ip ?? null };
};

export async function listVerifications(
  req: Req<Record<string, string>, unknown, VerificationsQuery>,
  res: Response,
) {
  const page = await service.queue(req.query);
  sendList(res, page.items, page.nextCursor);
}

export async function getVerification(req: Req<{ id: string }>, res: Response) {
  sendResource(res, await service.getSubmission(req.params.id, actorOf(req)));
}

export async function fileLink(req: Req<{ id: string; fileId: string }>, res: Response) {
  sendResource(res, await service.fileLink(req.params.id, req.params.fileId, actorOf(req)));
}

export async function startReview(req: Req<{ id: string }, { takeover?: boolean }>, res: Response) {
  sendResource(res, await service.startReview(req.params.id, actorOf(req), req.body?.takeover));
}

export async function approve(req: Req<{ id: string }, ApproveBody>, res: Response) {
  sendResource(res, await service.approve(req.params.id, actorOf(req), req.body.rollCheck));
}

export async function reject(req: Req<{ id: string }, RejectBody>, res: Response) {
  sendResource(res, await service.reject(req.params.id, actorOf(req), req.body));
}

export async function getAdvocate(req: Req<{ id: string }>, res: Response) {
  sendResource(res, await service.getAdvocate(req.params.id, actorOf(req)));
}

export async function suspend(req: Req<{ id: string }, { reason: string }>, res: Response) {
  sendResource(res, await service.suspend(req.params.id, actorOf(req), req.body.reason));
}

export async function reinstate(req: Req<{ id: string }>, res: Response) {
  sendResource(res, await service.reinstate(req.params.id, actorOf(req)));
}

export async function listUsers(
  req: Req<Record<string, string>, unknown, UsersQuery>,
  res: Response,
) {
  const page = await service.listUsers(req.query, actorOf(req));
  sendList(res, page.items, page.nextCursor);
}

export async function deleteUser(req: Req<{ id: string }>, res: Response) {
  sendResource(res, await service.deleteUser(req.params.id, actorOf(req)));
}

export async function bulkDeleteUsers(
  req: Req<Record<string, string>, BulkDeleteUsersBody>,
  res: Response,
) {
  sendResource(res, await service.bulkDeleteUsers(req.body.ids, actorOf(req)));
}

export async function restoreUser(req: Req<{ id: string }>, res: Response) {
  sendResource(res, await service.restoreUser(req.params.id, actorOf(req)));
}

export async function auditLogs(
  req: Req<Record<string, string>, unknown, AuditLogsQuery>,
  res: Response,
) {
  const page = await service.auditLogs(req.query);
  sendList(res, page.items, page.nextCursor);
}

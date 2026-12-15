import type { Request, Response } from 'express';
import { AppError } from '../../lib/errors.js';
import { sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { requireAdmin } from '../../middleware/adminAuth.js';
import { requireAuth } from '../../middleware/auth.js';
import type { ImportQuery } from '../courts/courts.admin.schemas.js';
import type { AdminActor } from '../enrolment/enrolment.service.js';
import * as admin from './limitation.admin.service.js';
import type {
  AdminRulesQuery,
  CalculateBody,
  CreateRuleBody,
  ListCalcsQuery,
  PatchCalcBody,
  PatchRuleBody,
  RulesQuery,
  SaveCalcBody,
} from './limitation.schemas.js';
import * as service from './limitation.service.js';

/** validate() has already replaced params / query / body with the parsed values. */
const uid = (req: Request) => requireAuth(req).userId;
const query = <T>(req: Request) => req.query as unknown as T;

// --- App --------------------------------------------------------------------------------------
export async function listRules(req: Request, res: Response) {
  const page = await service.listRules(query<RulesQuery>(req));
  sendList(res, page.items, page.nextCursor);
}

export async function calculate(
  req: Request<Record<string, string>, unknown, CalculateBody>,
  res: Response,
) {
  sendResource(res, await service.calculateOnly(req.body));
}

export async function saveCalc(
  req: Request<Record<string, string>, unknown, SaveCalcBody>,
  res: Response,
) {
  sendResource(res, await service.saveCalc(uid(req), req.body), 201);
}

export async function listCalcs(req: Request, res: Response) {
  const page = await service.listCalcs(uid(req), query<ListCalcsQuery>(req));
  sendList(res, page.items, page.nextCursor);
}

export async function getCalc(req: Request<{ id: string }>, res: Response) {
  sendResource(res, await service.getCalc(uid(req), req.params.id));
}

export async function patchCalc(
  req: Request<{ id: string }, unknown, PatchCalcBody>,
  res: Response,
) {
  sendResource(res, await service.patchCalc(uid(req), req.params.id, req.body));
}

export async function deleteCalc(req: Request<{ id: string }>, res: Response) {
  await service.deleteCalc(uid(req), req.params.id);
  sendNoContent(res);
}

// --- Admin ------------------------------------------------------------------------------------
const actorOf = (req: Request): AdminActor => {
  const a = requireAdmin(req);
  return { adminId: a.adminId, roles: a.roles, ip: req.ip ?? null };
};

export async function adminListRules(req: Request, res: Response) {
  const page = await admin.listRules(query<AdminRulesQuery>(req));
  sendList(res, page.items, page.nextCursor);
}

export async function adminGetRule(req: Request<{ id: string }>, res: Response) {
  sendResource(res, await admin.getRule(req.params.id));
}

export async function adminCreateRule(
  req: Request<Record<string, string>, unknown, CreateRuleBody>,
  res: Response,
) {
  sendResource(res, await admin.createRule(actorOf(req), req.body), 201);
}

export async function adminPatchRule(
  req: Request<{ id: string }, unknown, PatchRuleBody>,
  res: Response,
) {
  sendResource(res, await admin.updateRule(actorOf(req), req.params.id, req.body));
}

export async function adminApproveRule(req: Request<{ id: string }>, res: Response) {
  sendResource(res, await admin.approveRule(actorOf(req), req.params.id));
}

export async function adminImportRules(req: Request, res: Response) {
  if (typeof req.body !== 'string' || req.body.trim() === '') {
    throw AppError.validation([
      {
        location: 'body',
        path: 'body',
        message: 'Send the CSV file as the request body with Content-Type: text/csv.',
        code: 'custom',
      },
    ]);
  }
  const apply = query<ImportQuery>(req).apply === 'true';
  sendResource(res, await admin.importRules(req.body, apply, actorOf(req)));
}

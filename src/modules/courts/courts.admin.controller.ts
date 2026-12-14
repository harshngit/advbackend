import type { Request, Response } from 'express';
import { AppError } from '../../lib/errors.js';
import { sendList, sendResource } from '../../lib/http.js';
import { requireAdmin } from '../../middleware/adminAuth.js';
import type { AdminActor } from '../enrolment/enrolment.service.js';
import type {
  AdminCourtsQuery,
  AdminHolidaysQuery,
  CreateCourtBody,
  CreateHolidayBody,
  ImportQuery,
  UpdateCourtBody,
} from './courts.admin.schemas.js';
import * as service from './courts.admin.service.js';

const actorOf = (req: Request): AdminActor => {
  const admin = requireAdmin(req);
  return { adminId: admin.adminId, roles: admin.roles, ip: req.ip ?? null };
};

/** The CSV body (sent as text/csv or text/plain). */
function csvBody(req: Request): string {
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
  return req.body;
}

const applyOf = (req: Request) => (req.query as unknown as ImportQuery).apply === 'true';

export async function listCourts(req: Request, res: Response) {
  const page = await service.listCourts(req.query as unknown as AdminCourtsQuery);
  sendList(res, page.items, page.nextCursor);
}

export async function getCourt(req: Request<{ id: string }>, res: Response) {
  sendResource(res, await service.getCourt(req.params.id));
}

export async function createCourt(req: Request, res: Response) {
  sendResource(res, await service.createCourt(req.body as CreateCourtBody, actorOf(req)), 201);
}

export async function updateCourt(req: Request<{ id: string }>, res: Response) {
  sendResource(
    res,
    await service.updateCourt(req.params.id, req.body as UpdateCourtBody, actorOf(req as Request)),
  );
}

export async function importCourts(req: Request, res: Response) {
  sendResource(res, await service.importCourts(csvBody(req), applyOf(req), actorOf(req)));
}

export async function listHolidays(req: Request, res: Response) {
  const page = await service.listHolidays(req.query as unknown as AdminHolidaysQuery);
  sendList(res, page.items, page.nextCursor);
}

export async function createHoliday(req: Request, res: Response) {
  sendResource(res, await service.createHoliday(req.body as CreateHolidayBody, actorOf(req)), 201);
}

export async function deleteHoliday(req: Request<{ id: string }>, res: Response) {
  await service.deleteHoliday(req.params.id, actorOf(req as Request));
  res.status(204).end();
}

export async function importHolidays(req: Request, res: Response) {
  sendResource(res, await service.importHolidays(csvBody(req), applyOf(req), actorOf(req)));
}

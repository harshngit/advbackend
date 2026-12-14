import type { Request, Response } from 'express';
import { sendList, sendResource } from '../../lib/http.js';
import type { CourtHolidaysQuery, HolidaysQuery, ListCourtsQuery } from './courts.schemas.js';
import * as service from './courts.service.js';

/**
 * Courts and holidays rarely change: browsers/apps may reuse a response for a while, and Express
 * adds an ETag so a repeat request with If-None-Match gets 304. `private`: bearer routes.
 */
const COURTS_CACHE = 'private, max-age=300';
const HOLIDAYS_CACHE = 'private, max-age=3600';

export async function listCourts(req: Request, res: Response) {
  const { items, nextCursor } = await service.listCourts(req.query as unknown as ListCourtsQuery);
  res.setHeader('Cache-Control', COURTS_CACHE);
  sendList(res, items, nextCursor);
}

export async function getCourt(req: Request<{ id: string }>, res: Response) {
  const court = await service.getCourtDetail(req.params.id);
  res.setHeader('Cache-Control', COURTS_CACHE);
  sendResource(res, court);
}

export async function courtHolidays(req: Request<{ id: string }>, res: Response) {
  const page = await service.courtHolidays(
    req.params.id,
    req.query as unknown as CourtHolidaysQuery,
  );
  res.setHeader('Cache-Control', HOLIDAYS_CACHE);
  sendList(res, page.items, page.nextCursor);
}

export async function holidays(req: Request, res: Response) {
  const page = await service.holidays(req.query as unknown as HolidaysQuery);
  res.setHeader('Cache-Control', HOLIDAYS_CACHE);
  sendList(res, page.items, page.nextCursor);
}

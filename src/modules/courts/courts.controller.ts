import type { Request, Response } from 'express';
import { sendList } from '../../lib/http.js';
import type { ListCourtsQuery } from './courts.schemas.js';
import * as service from './courts.service.js';

export async function listCourts(req: Request, res: Response) {
  const { items, nextCursor } = await service.listCourts(req.query as unknown as ListCourtsQuery);
  sendList(res, items, nextCursor);
}

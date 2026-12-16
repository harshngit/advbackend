import type { Request, Response } from 'express';
import { sendList, sendResource } from '../../lib/http.js';
import { requireAuth } from '../../middleware/auth.js';
import type {
  NearbyQuery,
  ProfileQuery,
  PutAvailabilityBody,
  PutLocationBody,
  SearchQuery,
} from './nearby.schemas.js';
import * as service from './nearby.service.js';

const query = <T>(req: Request) => req.query as unknown as T;

export async function putLocation(
  req: Request<Record<string, string>, unknown, PutLocationBody>,
  res: Response,
) {
  sendResource(res, await service.putLocation(requireAuth(req).userId, req.body));
}

export async function getAvailability(req: Request, res: Response) {
  sendResource(res, await service.getAvailability(requireAuth(req).userId));
}

export async function putAvailability(
  req: Request<Record<string, string>, unknown, PutAvailabilityBody>,
  res: Response,
) {
  sendResource(res, await service.putAvailability(requireAuth(req).userId, req.body));
}

export async function nearby(req: Request, res: Response) {
  const out = await service.nearby(requireAuth(req).userId, query<NearbyQuery>(req));
  sendList(res, out.items, out.nextCursor, out.total === null ? {} : { total: out.total });
}

export async function search(req: Request, res: Response) {
  const out = await service.search(requireAuth(req).userId, query<SearchQuery>(req));
  sendList(res, out.items, out.nextCursor, out.total === null ? {} : { total: out.total });
}

export async function profile(req: Request<{ id: string }>, res: Response) {
  sendResource(
    res,
    await service.publicProfile(requireAuth(req).userId, req.params.id, query<ProfileQuery>(req)),
  );
}

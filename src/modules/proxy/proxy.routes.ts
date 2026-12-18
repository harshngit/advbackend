import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler, sendResource } from '../../lib/http.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as s from './proxy.schemas.js';
import * as proxy from './proxy.service.js';

/**
 * Mounted at /v1/proxy-requests (Module 18a, plans/18-feed-proxy.md). Verified advocates only
 * (clients 403, unverified 403 ADVOCATE_NOT_VERIFIED). Not visible → 404.
 */
export const proxyRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['advocate'], { verified: true }),
  validate(schemas),
  ...rest,
];
const byId = { params: s.proxyParams };
const me = (req: unknown) => requireAuth(req as Request).userId;
type IdReq<B = unknown> = Request<{ id: string }, unknown, B>;

proxyRouter.get(
  '/',
  route(
    { query: s.listProxyQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await proxy.listProxy(me(req), req.query as unknown as s.ListProxyQuery);
      res.json({
        items: out.items,
        nextCursor: out.nextCursor,
        locationNeeded: out.locationNeeded,
      });
    }),
  ),
);
proxyRouter.post(
  '/',
  route(
    { body: s.createProxyBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      sendResource(res, await proxy.createProxy(me(req), req.body as s.CreateProxyBody), 201);
    }),
  ),
);
proxyRouter.get(
  '/:id',
  route(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      sendResource(res, await proxy.getProxy(me(req), req.params.id));
    }),
  ),
);
proxyRouter.patch(
  '/:id',
  route(
    { ...byId, body: s.patchProxyBody },
    asyncHandler(async (req: IdReq<s.PatchProxyBody>, res: Response) => {
      sendResource(res, await proxy.patchProxy(me(req), req.params.id, req.body));
    }),
  ),
);
proxyRouter.post(
  '/:id/accept',
  route(
    byId,
    idempotency(),
    asyncHandler(async (req: IdReq, res: Response) => {
      sendResource(res, await proxy.acceptProxy(me(req), req.params.id));
    }),
  ),
);
for (const [path, action] of [
  ['release', 'release'],
  ['withdraw', 'withdraw'],
  ['cancel', 'cancel'],
  ['complete', 'complete'],
  ['no-show', 'no_show'],
] as const) {
  proxyRouter.post(
    `/:id/${path}`,
    route(
      byId,
      asyncHandler(async (req: IdReq, res: Response) => {
        sendResource(res, await proxy.endProxy(me(req), req.params.id, action));
      }),
    ),
  );
}
proxyRouter.post(
  '/:id/report',
  route(
    { ...byId, body: s.reportProxyBody },
    asyncHandler(async (req: IdReq<s.ReportProxyBody>, res: Response) => {
      const out = await proxy.reportProxy(me(req), req.params.id, req.body);
      sendResource(res, { reportId: out.reportId }, out.created ? 201 : 200);
    }),
  ),
);

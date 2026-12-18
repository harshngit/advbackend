import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import { feedGate } from './feed.gate.js';
import * as s from './feed.schemas.js';
import * as feed from './feed.service.js';

/**
 * Module 18b: network feed. Every route: authenticate → FEED_MODE gate (off / not allowed → 404)
 * → advocates only (clients 403). Reading: any advocate. Acting: verified advocates
 * (403 ADVOCATE_NOT_VERIFIED). Not visible → 404.
 */
const read = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  feedGate(),
  allow(['advocate']),
  validate(schemas),
  ...rest,
];
const act = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  feedGate(),
  allow(['advocate'], { verified: true }),
  validate(schemas),
  ...rest,
];
const byId = { params: s.idParams };
const me = (req: unknown) => requireAuth(req as Request).userId;
type IdReq<B = unknown> = Request<{ id: string }, unknown, B>;
const query = <T>(req: Request) => req.query as unknown as T;

/** Mounted at /v1/feed */
export const feedRouter = Router();
feedRouter.get(
  '/',
  read(
    { query: s.feedQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await feed.listFeed(me(req), query<s.FeedQuery>(req));
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
feedRouter.get(
  '/guidelines',
  read(
    {},
    asyncHandler(async (req: Request, res: Response) => {
      sendResource(res, await feed.guidelines(me(req)));
    }),
  ),
);

/** Mounted at /v1/posts */
export const postsRouter = Router();
postsRouter.post(
  '/',
  act(
    { body: s.createPostBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      const premium = requireAuth(req).premium;
      sendResource(
        res,
        await feed.createPost(me(req), req.body as s.CreatePostBody, { premium }),
        201,
      );
    }),
  ),
);
postsRouter.get(
  '/:id',
  read(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      sendResource(res, await feed.getPost(me(req), req.params.id));
    }),
  ),
);
postsRouter.delete(
  '/:id',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await feed.deletePost(me(req), req.params.id);
      sendNoContent(res);
    }),
  ),
);
postsRouter.post(
  '/:id/like',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await feed.likePost(me(req), req.params.id);
      sendNoContent(res);
    }),
  ),
);
postsRouter.delete(
  '/:id/like',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await feed.unlikePost(me(req), req.params.id);
      sendNoContent(res);
    }),
  ),
);
postsRouter.post(
  '/:id/save',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await feed.savePost(me(req), req.params.id, true);
      sendNoContent(res);
    }),
  ),
);
postsRouter.delete(
  '/:id/save',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await feed.savePost(me(req), req.params.id, false);
      sendNoContent(res);
    }),
  ),
);
postsRouter.get(
  '/:id/likes',
  read(
    { ...byId, query: s.pageQuery },
    asyncHandler(async (req: IdReq, res: Response) => {
      const out = await feed.listLikes(
        me(req),
        req.params.id,
        query<s.PageQuery>(req as unknown as Request),
      );
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
postsRouter.get(
  '/:id/comments',
  read(
    { ...byId, query: s.pageQuery },
    asyncHandler(async (req: IdReq, res: Response) => {
      const out = await feed.listComments(
        me(req),
        req.params.id,
        query<s.PageQuery>(req as unknown as Request),
      );
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
postsRouter.post(
  '/:id/comments',
  act(
    { ...byId, body: s.createCommentBody },
    idempotency(),
    asyncHandler(async (req: IdReq<s.CreateCommentBody>, res: Response) => {
      sendResource(res, await feed.createComment(me(req), req.params.id, req.body), 201);
    }),
  ),
);
postsRouter.post(
  '/:id/report',
  act(
    { ...byId, body: s.reportBody },
    asyncHandler(async (req: IdReq<s.ReportBody>, res: Response) => {
      const out = await feed.reportContent(me(req), 'post', req.params.id, req.body);
      sendResource(res, { reportId: out.reportId }, out.created ? 201 : 200);
    }),
  ),
);

/** Mounted at /v1/comments */
export const commentsRouter = Router();
commentsRouter.delete(
  '/:id',
  act(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      await feed.deleteComment(me(req), req.params.id);
      sendNoContent(res);
    }),
  ),
);
commentsRouter.post(
  '/:id/report',
  act(
    { ...byId, body: s.reportBody },
    asyncHandler(async (req: IdReq<s.ReportBody>, res: Response) => {
      const out = await feed.reportContent(me(req), 'comment', req.params.id, req.body);
      sendResource(res, { reportId: out.reportId }, out.created ? 201 : 200);
    }),
  ),
);

/** Mounted at /v1/users (next to the blocks routes): GET /:id/posts */
export const userPostsRouter = Router();
userPostsRouter.get(
  '/:id/posts',
  read(
    { ...byId, query: s.pageQuery },
    asyncHandler(async (req: IdReq, res: Response) => {
      const out = await feed.listUserPosts(
        me(req),
        req.params.id,
        query<s.PageQuery>(req as unknown as Request),
      );
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);

/** Mounted at /v1/me/saved-posts */
export const savedPostsRouter = Router();
savedPostsRouter.get(
  '/',
  act(
    { query: s.pageQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await feed.listSaved(me(req), query<s.PageQuery>(req));
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);

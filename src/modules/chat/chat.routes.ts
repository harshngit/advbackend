import { Router, type Request, type RequestHandler, type Response } from 'express';
import { asyncHandler, sendList, sendNoContent, sendResource } from '../../lib/http.js';
import { allow, authenticate, requireAuth } from '../../middleware/auth.js';
import { idempotency } from '../../middleware/idempotency.js';
import { validate, type RequestSchemas } from '../../middleware/validate.js';
import * as s from './chat.schemas.js';
import * as edit from './chat.edit.js';
import * as chat from './chat.service.js';

/**
 * Mounted at /v1/chats (Module 16, plans/16-chat.md). Clients and advocates; a thread you are not a
 * member of → 404. Sending is idempotent by `clientMsgId`, starting a chat by Idempotency-Key.
 */
export const chatsRouter = Router();

const route = (schemas: RequestSchemas, ...rest: RequestHandler[]) => [
  authenticate(),
  allow(['client', 'advocate']),
  validate(schemas),
  ...rest,
];
const byId = { params: s.threadParams };
const byMessage = { params: s.messageParams };
type MessageReq<B = unknown> = Request<{ id: string; messageId: string }, unknown, B>;
type IdReq<B = unknown> = Request<{ id: string }, unknown, B>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const me = (req: Request<any, any, any>) => requireAuth(req as Request).userId;

chatsRouter.get(
  '/',
  route(
    { query: s.listThreadsQuery },
    asyncHandler(async (req: Request, res: Response) => {
      const out = await chat.listThreads(me(req), req.query as unknown as s.ListThreadsQuery);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
chatsRouter.post(
  '/',
  route(
    { body: s.startThreadBody },
    idempotency(),
    asyncHandler(async (req: Request, res: Response) => {
      const auth = requireAuth(req);
      const { memberIds } = req.body as s.StartThreadBody;
      const out = await chat.startThread(
        {
          userId: auth.userId,
          role: auth.role === 'advocate' ? 'advocate' : 'client',
          verified: auth.advStatus === 'verified',
        },
        memberIds[0]!,
      );
      sendResource(res, out.thread, out.created ? 201 : 200);
    }),
  ),
);
chatsRouter.get(
  '/:id',
  route(
    byId,
    asyncHandler(async (req: IdReq, res: Response) => {
      sendResource(res, await chat.getThread(me(req), req.params.id));
    }),
  ),
);
chatsRouter.get(
  '/:id/messages',
  route(
    { ...byId, query: s.listMessagesQuery },
    asyncHandler(async (req: IdReq, res: Response) => {
      const q = req.query as unknown as s.ListMessagesQuery;
      const out = await chat.listMessages(me(req), req.params.id, q);
      sendList(res, out.items, out.nextCursor);
    }),
  ),
);
chatsRouter.post(
  '/:id/messages',
  route(
    { ...byId, body: s.sendMessageBody },
    asyncHandler(async (req: IdReq<s.SendMessageBody>, res: Response) => {
      const out = await chat.sendMessage(me(req), req.params.id, req.body);
      sendResource(res, out.message, out.created ? 201 : 200);
    }),
  ),
);
chatsRouter.patch(
  '/:id/messages/:messageId',
  route(
    { ...byMessage, body: s.editMessageBody },
    asyncHandler(async (req: MessageReq<{ body: string }>, res: Response) => {
      const { id, messageId } = req.params;
      sendResource(res, await edit.editMessage(me(req), id, messageId, req.body.body));
    }),
  ),
);
chatsRouter.delete(
  '/:id/messages/:messageId',
  route(
    byMessage,
    asyncHandler(async (req: MessageReq, res: Response) => {
      await edit.deleteMessage(me(req), req.params.id, req.params.messageId);
      sendNoContent(res);
    }),
  ),
);
chatsRouter.post(
  '/:id/messages/:messageId/report',
  route(
    { ...byMessage, body: s.reportBody },
    asyncHandler(async (req: MessageReq<s.ReportBody>, res: Response) => {
      const { id, messageId } = req.params;
      const out = await edit.reportMessage(me(req), id, messageId, req.body);
      sendResource(res, { reportId: out.reportId }, out.created ? 201 : 200);
    }),
  ),
);
chatsRouter.post(
  '/:id/read',
  route(
    { ...byId, body: s.readBody },
    asyncHandler(async (req: IdReq<{ upToMessageId: string }>, res: Response) => {
      await chat.markRead(me(req), req.params.id, req.body.upToMessageId);
      sendNoContent(res);
    }),
  ),
);
chatsRouter.put(
  '/:id/mute',
  route(
    { ...byId, body: s.muteBody },
    asyncHandler(async (req: IdReq<{ until: string | null }>, res: Response) => {
      sendResource(res, await chat.muteThread(me(req), req.params.id, req.body.until));
    }),
  ),
);

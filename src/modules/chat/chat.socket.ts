import type { Socket } from 'socket.io';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { CHAT } from './chat.config.js';
import { readBody, sendMessageBody } from './chat.schemas.js';
import { canType, markRead, sendMessage } from './chat.service.js';

/**
 * Chat over the socket (plans/16-chat.md): `chat:send`, `chat:read` (same functions as REST; ack
 * `{ ok: true, … }` or `{ ok: false, code }`) and `chat:typing` (relayed to the others who have the
 * chat open, never stored). `chat:join` / `chat:leave` are in realtime/server.ts.
 */
const withThread = z.object({ threadId: z.string().uuid() });
const typingPayload = withThread.extend({ typing: z.boolean() });

type Ack = (r: unknown) => void;
const INVALID = { ok: false, code: 'VALIDATION_FAILED' };

/** Splits `threadId` from the rest of the payload (the rest is the REST body). */
function split(raw: unknown): { id: string; rest: Record<string, unknown> } | null {
  const parsed = withThread.safeParse(raw);
  if (!parsed.success) return null;
  const rest = { ...(raw as Record<string, unknown>) };
  delete rest.threadId;
  return { id: parsed.data.threadId, rest };
}

export function registerChatSocket(socket: Socket, userId: string): void {
  const on = <T>(
    event: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    run: (threadId: string, body: T) => Promise<object>,
  ) =>
    socket.on(event, async (raw: unknown, ack?: Ack) => {
      const reply = (r: unknown) => {
        if (typeof ack === 'function') ack(r);
      };
      const p = split(raw);
      const body = p && schema.safeParse(p.rest);
      if (!p || !body?.success) return reply(INVALID);
      try {
        reply({ ok: true, ...(await run(p.id, body.data)) });
      } catch (err) {
        if (!(err instanceof AppError)) logger.error({ err, event }, 'chat socket event failed');
        reply({ ok: false, code: err instanceof AppError ? err.code : 'INTERNAL' });
      }
    });

  on('chat:send', sendMessageBody, async (threadId, body) => {
    const { message } = await sendMessage(userId, threadId, body);
    return { id: message.id, createdAt: message.createdAt };
  });
  on('chat:read', readBody, async (threadId, body) => {
    await markRead(userId, threadId, body.upToMessageId);
    return {};
  });

  let last = { id: '', typing: false, at: 0 };
  socket.on('chat:typing', async (raw: unknown) => {
    const p = typingPayload.safeParse(raw);
    if (!p.success) return;
    const { threadId, typing } = p.data;
    const room = `chat:${threadId}`;
    if (!socket.rooms.has(room)) return; // join first (membership is checked there)
    const now = Date.now();
    const since = now - last.at;
    if (since < CHAT.typingFlipMinMs) return;
    if (last.id === threadId && last.typing === typing && since < CHAT.typingMinMs) return;
    last = { id: threadId, typing, at: now };
    try {
      if (await canType(userId, threadId)) {
        socket.to(room).emit('chat:typing', { threadId, userId, typing });
      }
    } catch (err) {
      logger.debug({ err }, 'chat typing failed');
    }
  });
}

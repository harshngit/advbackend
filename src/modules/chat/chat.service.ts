import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { isBlockedEitherWay } from '../../lib/blocks.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { enforce } from '../../lib/rateLimit.js';
import { publish, realtimeServer } from '../../realtime/publish.js';
import type { Executor } from '../auth/auth.repo.js';
import { findLiveFile, isAttached } from '../files/files.repo.js';
import { assertOwnFile, avatarUrlFor } from '../files/files.service.js';
import { notify } from '../notifications/notify.js';
import { CHAT, READ_ONLY_MESSAGE } from './chat.config.js';
import * as repo from './chat.repo.js';
import type {
  ListMessagesQuery,
  ListThreadsQuery,
  Message,
  SendMessageBody,
  Thread,
  ThreadDetail,
} from './chat.schemas.js';
import { createDirectThread, findDirectThreadId, findPairThreadId } from './chat.threads.js';

/**
 * Chat (Module 16, plans/16-chat.md). REST and the socket call the same functions.
 *
 *  - Not a member → 404. A withdrawn SOS responder still reads up to when they left.
 *  - Can't write (SOS ended, block either way, an account suspended / being deleted) → one neutral
 *    409 CHAT_READ_ONLY: it never says which.
 *  - User text is stored encrypted and never logged, never put in a push.
 */
export interface Caller {
  userId: string;
  role: 'client' | 'advocate';
  verified: boolean;
}

const DAY = 24 * 3600_000;
const notFound = () => AppError.notFound('Chat not found.');
export const readOnly = () => AppError.conflict('CHAT_READ_ONLY', READ_ONLY_MESSAGE);
const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export function bodyOf(row: { body: string | null; body_encrypted: boolean | null }) {
  if (row.body === null) return null;
  return row.body_encrypted ? decrypt(row.body) : row.body;
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

/** Read-only is worked out every time: an SOS ends, a block or a suspension can be undone. */
export function isReadOnly(r: repo.ThreadRow): boolean {
  if (r.left_at !== null || r.me_suspended) return true;
  if (r.kind === 'sos') return !r.sos_live;
  // Groups: blocks don't stop a group; members who leave are gone (no row).
  if (r.kind === 'group') return false;
  return r.other_gone || r.blocked;
}

function previewOf(r: repo.ThreadRow): string {
  if (r.lm_deleted_at !== null) {
    return r.lm_sender_id === null ? 'Deleted user · message removed' : 'This message was deleted';
  }
  if (r.lm_kind === 'voice') return 'Voice message';
  if (r.lm_kind === 'location') return 'Location';
  const text = bodyOf({ body: r.lm_body, body_encrypted: r.lm_body_encrypted });
  if (r.lm_kind === 'file' && !text) return r.lm_mime?.startsWith('image/') ? 'Photo' : 'Document';
  const chars = Array.from((text ?? '').replace(/\s+/g, ' '));
  return chars.length > CHAT.previewChars
    ? `${chars.slice(0, CHAT.previewChars - 1).join('')}…`
    : chars.join('');
}

function titleOf(r: repo.ThreadRow): string {
  if (r.kind === 'sos') return 'SOS';
  if (r.kind === 'group') return r.g_title ?? 'Group';
  return r.other_id === null ? 'Deleted user' : (r.other_name ?? 'Advo360 user');
}

async function toThread(r: repo.ThreadRow): Promise<Thread> {
  const isGroup = r.kind === 'group';
  const photo = await avatarUrlFor(isGroup ? r.g_photo_file_id : r.other_avatar_file_id);
  return {
    id: r.id,
    kind: r.kind,
    title: titleOf(r),
    subtitle:
      r.kind === 'sos'
        ? r.sos_code
        : r.kind === 'consultation'
          ? 'Consultation'
          : isGroup
            ? `${r.member_count} members`
            : null,
    avatarUrl: photo,
    sosIncidentId: r.sos_incident_id,
    consultationId: r.consultation_id,
    otherMember:
      r.other_id === null
        ? null
        : { id: r.other_id, name: r.other_name, photoUrl: photo, role: r.other_role! },
    lastMessage:
      r.lm_id === null
        ? null
        : {
            id: r.lm_id,
            kind: r.lm_kind as Message['kind'],
            preview: previewOf(r),
            senderId: r.lm_sender_id,
            createdAt: iso(r.lm_created_at)!,
          },
    lastMessageAt: iso(r.last_message_at),
    unreadCount: r.unread,
    mutedUntil:
      r.muted_until !== null && new Date(r.muted_until) > new Date() ? iso(r.muted_until) : null,
    readOnly: isReadOnly(r),
    blockedByMe: r.blocked_by_me,
    pinned: r.sos_live,
    group: isGroup
      ? { description: r.g_description, memberCount: r.member_count, myRole: r.my_role }
      : null,
  };
}

function deletedReason(row: repo.MessageRow): Message['deletedReason'] {
  if (row.deleted_at === null) return null;
  if (row.sender_id === null) return 'account_deleted';
  if (row.deleted_by === row.sender_id) return 'sender';
  return row.deleted_by === null ? 'moderator' : 'group_admin';
}

/** `others`: the other current members (for read receipts on the viewer's own messages). */
export function toMessage(row: repo.MessageRow, viewer: string, others: repo.MemberRow[]): Message {
  const own = row.sender_id === viewer;
  const deleted = row.deleted_at !== null;
  const text = deleted ? null : bodyOf(row);
  const isLocation = row.kind === 'location';
  const read = others.filter(
    (m) => m.last_read_message_id !== null && m.last_read_message_id >= row.id,
  ).length;
  return {
    id: row.id,
    threadId: row.thread_id,
    kind: row.kind as Message['kind'],
    senderId: row.sender_id,
    body: isLocation ? null : text,
    file:
      deleted || row.file_id === null || row.file_mime === null
        ? null
        : { id: row.file_id, mime: row.file_mime, sizeBytes: Number(row.file_size) },
    location: isLocation && text ? (JSON.parse(text) as { lat: number; lng: number }) : null,
    durationSec: deleted ? null : row.duration_sec,
    replyTo: row.reply_to,
    editedAt: deleted ? null : iso(row.edited_at),
    deletedAt: iso(row.deleted_at),
    deletedReason: deletedReason(row),
    createdAt: iso(row.created_at)!,
    clientMsgId: own ? row.client_msg_id : null,
    readBy: own ? { count: read, all: others.length > 0 && read === others.length } : null,
  };
}

export async function loadThread(
  executor: Executor,
  me: string,
  id: string,
): Promise<repo.ThreadRow> {
  const [row] = await repo.findThreads(executor, me, { id, limit: 1 });
  if (!row) throw notFound();
  return row;
}

export const othersOf = (members: repo.MemberRow[], me: string) =>
  members.filter((m) => m.id !== me && m.left_at === null);

// ---------------------------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------------------------

const isBool = (v: string | null) => v === '1' || v === '0';
const isTime = (v: string | null) => v !== null && !Number.isNaN(Date.parse(v));

/** GET /v1/chats */
export async function listThreads(me: string, q: ListThreadsQuery) {
  const c = q.cursor ? decodeCursor(q.cursor, [isBool, isTime, isUuidValue]) : undefined;
  const rows = await repo.findThreads(db, me, {
    kind: q.kind,
    after: c ? { pinned: c[0] === '1', sortAt: c[1]!, id: c[2]! } : undefined,
    limit: q.limit + 1,
  });
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(page.map(toThread)),
    nextCursor:
      rows.length > q.limit && last
        ? encodeCursor([last.sos_live ? '1' : '0', last.sort_at, last.id])
        : null,
  };
}

/** GET /v1/chats/:id */
export async function getThread(me: string, id: string): Promise<ThreadDetail> {
  const row = await loadThread(db, me, id);
  const members = await repo.listMembers(db, id);
  return {
    ...(await toThread(row)),
    members: await Promise.all(
      members.map(async (m) => ({
        id: m.id,
        name: m.name,
        photoUrl: await avatarUrlFor(m.avatar_file_id),
        role: m.role,
        lastReadMessageId: m.last_read_message_id,
        left: m.left_at !== null,
        groupRole: row.kind === 'group' ? m.group_role : null,
      })),
    ),
  };
}

/** An advocate who can be written to: active, not suspended, not being deleted, not blocked. */
async function reachableAdvocate(me: string, id: string): Promise<boolean> {
  const row = await db
    .selectFrom('users as u')
    .innerJoin('advocate_profiles as p', 'p.user_id', 'u.id')
    .select('u.id')
    .where('u.id', '=', id)
    .where('u.role', '=', 'advocate')
    .where('u.status', '=', 'active')
    .where('u.deleted_at', 'is', null)
    .where('u.deletion_requested_at', 'is', null)
    .where('p.status', '!=', 'suspended')
    .executeTakeFirst();
  return row !== undefined && !(await isBlockedEitherWay(db, me, id));
}

/** 429 when this advocate already started the day's number of new chats. */
async function enforceDailyStarts(trx: Executor, starterId: string): Promise<void> {
  const recent = await trx
    .selectFrom('chat_threads')
    .select('created_at')
    .where('kind', '=', 'direct')
    .where('created_by', '=', starterId)
    .where('created_at', '>', new Date(Date.now() - DAY))
    .orderBy('created_at')
    .execute();
  if (recent.length < CHAT.newDirectPerDay) return;
  const frees = new Date(recent[0]!.created_at).getTime() + DAY;
  throw new AppError(
    429,
    'CHAT_LIMIT_REACHED',
    `You can start at most ${CHAT.newDirectPerDay} new chats a day. Please try again later.`,
    {
      details: { limit: CHAT.newDirectPerDay, retryAt: new Date(frees).toISOString() },
      retryAfterSec: Math.max(1, Math.ceil((frees - Date.now()) / 1000)),
    },
  );
}

/**
 * Opens (or finds) the direct thread of two advocates. `limited: false` skips the daily limit
 * (where another rule already allows the chat, e.g. the poster of a job and an applicant).
 */
export async function openDirect(
  starterId: string,
  otherId: string,
  options: { limited: boolean },
): Promise<{ id: string; created: boolean }> {
  return db.transaction().execute(async (trx) => {
    const key = `chat:start:${starterId}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
    const existing = await findDirectThreadId(trx, starterId, otherId);
    if (existing) return { id: existing, created: false };
    if (options.limited) await enforceDailyStarts(trx, starterId);
    return createDirectThread(trx, starterId, otherId);
  });
}

/**
 * POST /v1/chats. With a client (either way round): the pair's consultation thread, never a new
 * one. Advocate ↔ advocate: the existing thread, else a new one (verified advocates only).
 */
export async function startThread(caller: Caller, otherId: string) {
  const me = caller.userId;
  const nobody = () => AppError.notFound('This person is not available.');
  if (otherId === me) {
    throw AppError.businessRule('CANNOT_CHAT_WITH_SELF', "You can't chat with yourself.");
  }
  const consultation =
    caller.role === 'client'
      ? await findPairThreadId(db, me, otherId)
      : await findPairThreadId(db, otherId, me);
  if (consultation) return { thread: await getThread(me, consultation), created: false };
  if (caller.role === 'client') throw nobody();

  const direct = await findDirectThreadId(db, me, otherId);
  if (direct) return { thread: await getThread(me, direct), created: false };
  if (!caller.verified) {
    throw AppError.forbidden(
      'You can start chats once your enrolment is verified.',
      'ADVOCATE_NOT_VERIFIED',
    );
  }
  if (!(await reachableAdvocate(me, otherId))) throw nobody();
  const opened = await openDirect(me, otherId, { limited: true });
  return { thread: await getThread(me, opened.id), created: opened.created };
}

/** PUT /v1/chats/:id/mute: no pushes until then; messages and unread counts go on. */
export async function muteThread(me: string, id: string, until: string | null) {
  const row = await loadThread(db, me, id);
  if (row.left_at !== null) throw notFound();
  const value = until !== null && new Date(until) > new Date() ? new Date(until) : null;
  await db
    .updateTable('chat_members')
    .set({ muted_until: value })
    .where('thread_id', '=', id)
    .where('user_id', '=', me)
    .execute();
  return { mutedUntil: iso(value) };
}

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------

/** GET /v1/chats/:id/messages: newest first (`before`), or oldest first to catch up (`after`). */
export async function listMessages(me: string, id: string, q: ListMessagesQuery) {
  const thread = await loadThread(db, me, id);
  const [rows, members] = await Promise.all([
    repo.listMessages(db, id, {
      before: q.before,
      after: q.after,
      until: thread.left_at,
      limit: q.limit + 1,
    }),
    repo.listMembers(db, id),
  ]);
  const page = rows.slice(0, q.limit);
  const others = othersOf(members, me);
  return {
    items: page.map((r) => toMessage(r, me, others)),
    nextCursor: rows.length > q.limit ? page.at(-1)!.id : null,
  };
}

/** The content columns of a new message. Text, captions and locations are stored encrypted. */
async function contentOf(trx: Executor, me: string, body: SendMessageBody) {
  const sealed = (text: string | null | undefined) =>
    text ? { body: encrypt(text), body_encrypted: true } : { body: null, body_encrypted: false };
  switch (body.kind) {
    case 'text':
      return { kind: body.kind, ...sealed(body.body) };
    case 'location':
      return { kind: body.kind, ...sealed(JSON.stringify(body.location)) };
    case 'file':
    case 'voice': {
      const purpose = body.kind === 'voice' ? 'chat_voice' : 'chat';
      const file = await assertOwnFile(me, body.fileId, purpose, 'fileId');
      // One upload, one message: deleting the message then frees the file.
      await findLiveFile(trx, file.id, { forUpdate: true });
      if (await isAttached(trx, file.id)) {
        throw AppError.businessRule(
          'FILE_ALREADY_USED',
          'This file was already sent. Upload it again to send it again.',
        );
      }
      return {
        kind: body.kind,
        file_id: file.id,
        duration_sec: body.kind === 'voice' ? file.duration_sec : null,
        ...sealed(body.kind === 'file' ? body.body : null),
      };
    }
  }
}

/**
 * Sends a message (POST /v1/chats/:id/messages and socket `chat:send`). The same `clientMsgId`
 * again returns the first message (`created: false`).
 */
export async function sendMessage(
  me: string,
  id: string,
  body: SendMessageBody,
): Promise<{ message: Message; created: boolean }> {
  await loadThread(db, me, id);
  const earlier = await repo.findByClientMsgId(db, id, me, body.clientMsgId);
  if (earlier) {
    const others = othersOf(await repo.listMembers(db, id), me);
    return { message: toMessage(earlier, me, others), created: false };
  }
  await enforce(
    `chat-send:${me}`,
    CHAT.sendPerMinute,
    60,
    'You are sending messages too fast. Please wait a moment.',
  );

  const result = await db.transaction().execute(async (trx) => {
    await repo.lockThread(trx, id);
    const thread = await loadThread(trx, me, id);
    if (isReadOnly(thread)) throw readOnly();
    const again = await repo.findByClientMsgId(trx, id, me, body.clientMsgId);
    if (again) return { row: again, created: false };
    if (thread.kind === 'direct') {
      const state = await repo.replyState(trx, id, me);
      if (!state.replied && state.mine >= CHAT.maxBeforeReply) {
        throw AppError.conflict(
          'CHAT_WAIT_FOR_REPLY',
          `You can send ${CHAT.maxBeforeReply} messages until they reply.`,
          { limit: CHAT.maxBeforeReply },
        );
      }
    }
    if (body.replyTo && !(await repo.findMessage(trx, id, body.replyTo))) {
      throw AppError.validation([
        {
          location: 'body',
          path: 'replyTo',
          message: 'That message is not in this chat.',
          code: 'custom',
        },
      ]);
    }
    const inserted = await trx
      .insertInto('messages')
      .values({
        thread_id: id,
        sender_id: me,
        client_msg_id: body.clientMsgId,
        reply_to: body.replyTo ?? null,
        ...(await contentOf(trx, me, body)),
      })
      .returning(['id', 'created_at'])
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('chat_threads')
      .set({ last_message_at: inserted.created_at })
      .where('id', '=', id)
      .execute();
    await repo.moveReadPointer(trx, id, me, inserted.id);
    return { row: (await repo.findMessage(trx, id, inserted.id))!, created: true };
  });

  const members = await repo.listMembers(db, id);
  const message = toMessage(result.row, me, othersOf(members, me));
  if (result.created) {
    publishMessage('chat:message', result.row, members);
    void pushNewMessage(id, me, message.id, members).catch((err: unknown) =>
      logger.error({ err, threadId: id, messageId: message.id }, 'chat push failed'),
    );
  }
  return { message, created: result.created };
}

/**
 * After commit: the message to every current member's own room. Each gets their own view (readBy
 * and clientMsgId are the sender's only).
 */
export function publishMessage(event: string, row: repo.MessageRow, members: repo.MemberRow[]) {
  for (const m of members) {
    if (m.left_at !== null) continue;
    const others = m.id === row.sender_id ? othersOf(members, m.id) : [];
    publish(`user:${m.id}`, event, toMessage(row, m.id, others));
  }
}

/** Users with this chat open on a connected device (any process): no push for them. */
async function viewersOf(threadId: string): Promise<Set<string>> {
  const io = realtimeServer();
  if (!io) return new Set();
  try {
    const sockets = await io.in(`chat:${threadId}`).fetchSockets();
    return new Set(sockets.map((s) => (s.data as { id: string }).id));
  } catch {
    return new Set();
  }
}

async function pushNewMessage(
  threadId: string,
  senderId: string,
  messageId: string,
  members: repo.MemberRow[],
): Promise<void> {
  const viewing = await viewersOf(threadId);
  const now = new Date();
  const recipients = othersOf(members, senderId)
    .filter((m) => !viewing.has(m.id) && (m.muted_until === null || new Date(m.muted_until) <= now))
    .map((m) => m.id);
  if (recipients.length === 0) return;
  const thread = await db
    .selectFrom('chat_threads')
    .select('kind')
    .where('id', '=', threadId)
    .executeTakeFirst();
  const sender = members.find((m) => m.id === senderId);
  await notify('chat.message', {
    recipients,
    data: { threadId, messageId },
    // Shown only with "details on lock screen", and never for an SOS chat.
    context: { senderName: thread?.kind === 'sos' ? null : (sender?.name ?? null) },
    dedupeKey: `chat.message:${messageId}`,
  });
}

/** POST /v1/chats/:id/read and socket `chat:read`: forward only. */
export async function markRead(me: string, id: string, upToMessageId: string): Promise<void> {
  const thread = await loadThread(db, me, id);
  if (thread.left_at !== null) throw notFound();
  if (!(await repo.findMessage(db, id, upToMessageId))) {
    throw AppError.notFound('Message not found.');
  }
  if (!(await repo.moveReadPointer(db, id, me, upToMessageId))) return;
  publish(`chat:${id}`, 'chat:read', { threadId: id, userId: me, upToMessageId });
  publish(`user:${me}`, 'me:changed', { fields: ['counts'] });
}

/** May this member's "typing…" be shown to the others? (Never in a read-only chat.) */
export async function canType(me: string, id: string): Promise<boolean> {
  const [row] = await repo.findThreads(db, me, { id, limit: 1 });
  return row !== undefined && !isReadOnly(row);
}

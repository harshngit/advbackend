import { db } from '../../db/kysely.js';
import { encrypt } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { enforce } from '../../lib/rateLimit.js';
import type { Executor } from '../auth/auth.repo.js';
import { notifyAdmins } from '../notifications/admin-notify.js';
import { insertAudit } from '../audit/audit.repo.js';
import { insertReport, releaseUnlessReported } from '../reports/reports.repo.js';
import { canModerate } from './chat.groups.js';
import { CHAT } from './chat.config.js';
import * as repo from './chat.repo.js';
import type { Message, ReportBody } from './chat.schemas.js';
import {
  bodyOf,
  isReadOnly,
  loadThread,
  othersOf,
  publishMessage,
  readOnly,
  toMessage,
} from './chat.service.js';

/**
 * Edit (15 min, text only), delete for everyone (1 h) and report a message (plans/16-chat.md).
 * Members get `chat:updated` with the message as it is now.
 */
const messageNotFound = () => AppError.notFound('Message not found.');
const olderThan = (row: repo.MessageRow, ms: number) =>
  Date.now() - new Date(row.created_at).getTime() > ms;

async function announce(row: repo.MessageRow): Promise<repo.MemberRow[]> {
  const members = await repo.listMembers(db, row.thread_id);
  publishMessage('chat:updated', row, members);
  return members;
}

/** PATCH /v1/chats/:id/messages/:mid */
export async function editMessage(
  me: string,
  threadId: string,
  messageId: string,
  text: string,
): Promise<Message> {
  const { row, changed } = await db.transaction().execute(async (trx) => {
    await repo.lockThread(trx, threadId);
    const thread = await loadThread(trx, me, threadId);
    const m = await repo.findMessage(trx, threadId, messageId);
    if (!m || m.sender_id !== me || m.deleted_at !== null) throw messageNotFound();
    if (isReadOnly(thread)) throw readOnly();
    if (m.kind !== 'text') {
      throw AppError.businessRule('MESSAGE_NOT_EDITABLE', 'Only text messages can be edited.');
    }
    if (olderThan(m, CHAT.editWindowMs)) {
      throw AppError.businessRule(
        'MESSAGE_EDIT_EXPIRED',
        'Messages can be edited for 15 minutes after sending.',
      );
    }
    if (bodyOf(m) === text) return { row: m, changed: false };
    await trx
      .updateTable('messages')
      .set({ body: encrypt(text), body_encrypted: true, edited_at: new Date() })
      .where('id', '=', messageId)
      .execute();
    return { row: (await repo.findMessage(trx, threadId, messageId))!, changed: true };
  });
  const members = changed ? await announce(row) : await repo.listMembers(db, threadId);
  return toMessage(row, me, othersOf(members, me));
}

/**
 * Empties a message for everyone and frees its file (kept while a report on it is open).
 * `deletedBy` null = a moderator.
 */
export async function eraseMessage(
  trx: Executor,
  m: { id: string; file_id: string | null },
  deletedBy: string | null,
): Promise<void> {
  await trx
    .updateTable('messages')
    .set({
      body: null,
      body_encrypted: false,
      file_id: null,
      duration_sec: null,
      deleted_at: new Date(),
      deleted_by: deletedBy,
    })
    .where('id', '=', m.id)
    .execute();
  if (m.file_id) await releaseUnlessReported(trx, m.file_id);
}

/** After a moderator removed a message: the members' apps replace it. */
export async function announceById(threadId: string, messageId: string): Promise<void> {
  const row = await repo.findMessage(db, threadId, messageId);
  if (row) await announce(row);
}

/** DELETE /v1/chats/:id/messages/:mid: for everyone. Also in a read-only chat. */
export async function deleteMessage(
  me: string,
  threadId: string,
  messageId: string,
): Promise<void> {
  const row = await db.transaction().execute(async (trx) => {
    await repo.lockThread(trx, threadId);
    await loadThread(trx, me, threadId);
    const m = await repo.findMessage(trx, threadId, messageId);
    if (!m || m.kind === 'system') throw messageNotFound();
    if (m.sender_id !== me) {
      // Module 16c: the owner or an admin of a group removes any message in it (audited).
      if (!(await canModerate(trx, me, threadId))) throw messageNotFound();
      if (m.deleted_at !== null) return null;
      await eraseMessage(trx, m, me);
      await insertAudit(trx, {
        actorType: 'user',
        actorId: me,
        action: 'chat.group_message_delete',
        targetType: 'message',
        targetId: m.id,
        meta: { threadId, senderId: m.sender_id },
      });
      return (await repo.findMessage(trx, threadId, messageId))!;
    }
    if (m.deleted_at !== null) return null;
    if (olderThan(m, CHAT.deleteWindowMs)) {
      throw AppError.businessRule(
        'MESSAGE_DELETE_EXPIRED',
        'Messages can be deleted for everyone for 1 hour after sending.',
      );
    }
    await eraseMessage(trx, m, me);
    return (await repo.findMessage(trx, threadId, messageId))!;
  });
  if (row) await announce(row);
}

/**
 * POST /v1/chats/:id/messages/:mid/report: one report per person and message. It keeps its own
 * (encrypted) copy of the message until a moderator decides.
 */
export async function reportMessage(
  me: string,
  threadId: string,
  messageId: string,
  body: ReportBody,
): Promise<{ reportId: string; created: boolean }> {
  await loadThread(db, me, threadId);
  await enforce(`report:${me}`, 20, 3600, 'Too many reports. Please try again later.');
  const out = await db.transaction().execute(async (trx) => {
    await repo.lockThread(trx, threadId);
    const thread = await loadThread(trx, me, threadId);
    const m = await repo.findMessage(trx, threadId, messageId);
    const seen =
      m && (thread.left_at === null || new Date(m.created_at) <= new Date(thread.left_at));
    if (!seen || m.kind === 'system' || m.deleted_at !== null) throw messageNotFound();
    if (m.sender_id === me) {
      throw AppError.businessRule('CANNOT_REPORT_OWN', "You can't report your own message.");
    }
    return insertReport(trx, {
      reporterId: me,
      targetType: 'message',
      targetId: messageId,
      reason: body.reason,
      note: body.note ?? null,
      evidenceBody: m.body,
      evidenceFileId: m.file_id,
    });
  });
  if (out.created) {
    // Moderators: a generic line only, never the message itself.
    await notifyAdmins('content.reported', {
      data: { reportId: out.id, targetType: 'message' },
      dedupeKey: `content.reported:${out.id}`,
    });
  }
  return { reportId: out.id, created: out.created };
}

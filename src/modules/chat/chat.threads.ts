import { logger } from '../../lib/logger.js';
import { realtimeServer } from '../../realtime/publish.js';
import type { Executor } from '../auth/auth.repo.js';

/**
 * Chat-thread core (plans/00-architecture.md: built in Module 11, reused by Modules 15 and 16).
 * Threads, members and system messages only; the chat routes are in chat.routes.ts.
 */

/** The incident's SOS thread (one per incident; safe to call twice). The requester owns it. */
export async function createSosThread(
  db: Executor,
  incidentId: string,
  requesterId: string,
): Promise<string> {
  const inserted = await db
    .insertInto('chat_threads')
    .values({ kind: 'sos', sos_incident_id: incidentId, created_by: requesterId, title: 'SOS' })
    .onConflict((oc) => oc.column('sos_incident_id').doNothing())
    .returning('id')
    .executeTakeFirst();
  const id =
    inserted?.id ??
    (
      await db
        .selectFrom('chat_threads')
        .select('id')
        .where('sos_incident_id', '=', incidentId)
        .executeTakeFirstOrThrow()
    ).id;
  await addMember(db, id, requesterId, 'owner');
  return id;
}

export async function findSosThreadId(db: Executor, incidentId: string): Promise<string | null> {
  const row = await db
    .selectFrom('chat_threads')
    .select('id')
    .where('sos_incident_id', '=', incidentId)
    .executeTakeFirst();
  return row?.id ?? null;
}

export const pairKey = (clientId: string, advocateId: string) => `${clientId}:${advocateId}`;

/**
 * The one consultation thread of a client + advocate: opened when a consultation is accepted (or
 * confirmed), reused by later ones. Points the request at it and writes the system line. Call it in
 * the transaction that accepts the request.
 */
export async function openConsultationThread(
  trx: Executor,
  c: { consultationId: string; clientId: string; advocateId: string },
  line = 'Consultation accepted',
): Promise<string> {
  const key = pairKey(c.clientId, c.advocateId);
  await trx
    .insertInto('chat_threads')
    .values({
      kind: 'consultation',
      pair_key: key,
      consultation_id: c.consultationId,
      created_by: c.advocateId,
    })
    .onConflict((oc) => oc.column('pair_key').where('pair_key', 'is not', null).doNothing())
    .execute();
  const { id } = await trx
    .selectFrom('chat_threads')
    .select('id')
    .where('pair_key', '=', key)
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('chat_members')
    .values([c.clientId, c.advocateId].map((user_id) => ({ thread_id: id, user_id })))
    .onConflict((oc) => oc.columns(['thread_id', 'user_id']).doNothing())
    .execute();
  await trx
    .updateTable('consultation_requests')
    .set({ chat_thread_id: id })
    .where('id', '=', c.consultationId)
    .execute();
  await systemMessage(trx, id, line);
  return id;
}

/** The pair's consultation thread, if one was ever opened. */
export async function findPairThreadId(
  db: Executor,
  clientId: string,
  advocateId: string,
): Promise<string | null> {
  const row = await db
    .selectFrom('chat_threads')
    .select('id')
    .where('pair_key', '=', pairKey(clientId, advocateId))
    .executeTakeFirst();
  return row?.id ?? null;
}

export const directKey = (a: string, b: string) => (a < b ? `${a}:${b}` : `${b}:${a}`);

export async function findDirectThreadId(
  db: Executor,
  a: string,
  b: string,
): Promise<string | null> {
  const row = await db
    .selectFrom('chat_threads')
    .select('id')
    .where('direct_key', '=', directKey(a, b))
    .executeTakeFirst();
  return row?.id ?? null;
}

/** An advocate ↔ advocate thread (one per pair; safe to call twice). Rules are the caller's. */
export async function createDirectThread(
  db: Executor,
  starterId: string,
  otherId: string,
): Promise<{ id: string; created: boolean }> {
  const inserted = await db
    .insertInto('chat_threads')
    .values({ kind: 'direct', direct_key: directKey(starterId, otherId), created_by: starterId })
    .onConflict((oc) => oc.column('direct_key').doNothing())
    .returning('id')
    .executeTakeFirst();
  const id = inserted?.id ?? (await findDirectThreadId(db, starterId, otherId))!;
  await db
    .insertInto('chat_members')
    .values([starterId, otherId].map((user_id) => ({ thread_id: id, user_id })))
    .onConflict((oc) => oc.columns(['thread_id', 'user_id']).doNothing())
    .execute();
  return { id, created: inserted !== undefined };
}

/** Adds (or re-adds after leaving) a member. */
export async function addMember(
  db: Executor,
  threadId: string,
  userId: string,
  role: 'owner' | 'admin' | 'member' = 'member',
): Promise<void> {
  await db
    .insertInto('chat_members')
    .values({ thread_id: threadId, user_id: userId, role })
    .onConflict((oc) =>
      oc.columns(['thread_id', 'user_id']).doUpdateSet({ left_at: null, joined_at: new Date() }),
    )
    .execute();
}

export async function removeMember(db: Executor, threadId: string, userId: string): Promise<void> {
  await db
    .updateTable('chat_members')
    .set({ left_at: new Date() })
    .where('thread_id', '=', threadId)
    .where('user_id', '=', userId)
    .where('left_at', 'is', null)
    .execute();
  // Their sockets leave the room too (typing / read events), on every process.
  try {
    realtimeServer()?.in(`user:${userId}`).socketsLeave(`chat:${threadId}`);
  } catch (err) {
    logger.debug({ err }, 'chat: leaving the room failed');
  }
}

/** A system line in the thread ("An advocate accepted"). No sender; never counts as unread. */
export async function systemMessage(db: Executor, threadId: string, text: string): Promise<string> {
  const row = await db
    .insertInto('messages')
    .values({ thread_id: threadId, kind: 'system', body: text, sender_id: null })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db
    .updateTable('chat_threads')
    .set({ last_message_at: new Date() })
    .where('id', '=', threadId)
    .execute();
  return row.id;
}

/**
 * Account purge, in the user's transaction BEFORE the user row goes: erases what they wrote. The
 * rows stay for the other side ("Deleted user · message removed"); files are released by the purge.
 * Returns the threads to check afterwards with `deleteEmptyThreads`.
 */
export async function eraseMessagesOf(trx: Executor, userId: string): Promise<string[]> {
  await trx
    .updateTable('messages')
    .set((eb) => ({
      body: null,
      body_encrypted: false,
      file_id: null,
      duration_sec: null,
      deleted_at: eb.fn.coalesce('deleted_at', eb.val(new Date())),
    }))
    .where('sender_id', '=', userId)
    .execute();
  const rows = await trx
    .selectFrom('chat_members')
    .select('thread_id')
    .where('user_id', '=', userId)
    .execute();
  return rows.map((r) => r.thread_id);
}

/** Deletes these threads when nobody is left in them (SOS threads go with their incident). */
export async function deleteEmptyThreads(trx: Executor, threadIds: string[]): Promise<number> {
  if (threadIds.length === 0) return 0;
  const res = await trx
    .deleteFrom('chat_threads')
    .where('id', 'in', threadIds)
    .where('kind', '!=', 'sos')
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('chat_members')
            .select('chat_members.user_id')
            .whereRef('chat_members.thread_id', '=', 'chat_threads.id'),
        ),
      ),
    )
    .executeTakeFirst();
  return Number(res.numDeletedRows);
}

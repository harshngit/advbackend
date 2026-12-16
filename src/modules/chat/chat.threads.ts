import type { Executor } from '../auth/auth.repo.js';

/**
 * Chat-thread core (plans/00-architecture.md: built in Module 11, reused by Module 15/16 for the
 * chat routes). Threads, members and system messages only; no routes here.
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
}

/** A system line in the thread ("An advocate accepted"). No sender. */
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

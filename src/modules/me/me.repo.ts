import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

/** Quota for a Premium account (spec-v1: "50 GB vault"); the free quota lives in storage_usage. */
export const PREMIUM_QUOTA_BYTES = 50 * 1024 ** 3;
export const FREE_QUOTA_BYTES = 5 * 1024 ** 3;

export async function updateProfile(
  db: Executor,
  userId: string,
  values: {
    fullName?: string;
    languages?: string[];
    city?: string | null;
    avatarFileId?: string | null;
  },
): Promise<void> {
  const set: {
    full_name?: string;
    languages?: string[];
    city?: string | null;
    avatar_file_id?: string | null;
  } = {};
  if (values.fullName !== undefined) set.full_name = values.fullName;
  if (values.languages !== undefined) set.languages = values.languages;
  if (values.city !== undefined) set.city = values.city;
  if (values.avatarFileId !== undefined) set.avatar_file_id = values.avatarFileId;
  await db
    .updateTable('users')
    .set({ ...set, updated_at: new Date() })
    .where('id', '=', userId)
    .execute();
}

/** advocate_profiles.bio ("About"). The profile row is created at advocate sign-up. */
export async function updateAdvocateBio(db: Executor, userId: string, bio: string | null) {
  await db
    .updateTable('advocate_profiles')
    .set({ bio, updated_at: new Date() })
    .where('user_id', '=', userId)
    .execute();
}

export async function countUnreadNotifications(db: Executor, userId: string): Promise<number> {
  const row = await db
    .selectFrom('notifications')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('user_id', '=', userId)
    .where('in_list', '=', true)
    .where('read_at', 'is', null)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/**
 * Threads the user is still a member of that have at least one message from someone else newer
 * than their read marker. "Newer" = later (created_at, id) than the marker message: UUIDv7 ids are
 * only ordered by millisecond, so two messages in the same millisecond can sort either way by id
 * alone. If the marker message is gone (purged), the id comparison is used.
 * System lines (no sender) never count: "SOS sent" or "Consultation accepted" is not a message.
 */
export async function countUnreadChatThreads(db: Executor, userId: string): Promise<number> {
  const row = await db
    .selectFrom('chat_members as cm')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('cm.user_id', '=', userId)
    .where('cm.left_at', 'is', null)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('messages as m')
          .select(sql`1`.as('one'))
          .whereRef('m.thread_id', '=', 'cm.thread_id')
          .where('m.deleted_at', 'is', null)
          .where('m.sender_id', '!=', userId)
          .where(
            // Wrapped in ( ): Kysely does not bracket raw SQL, and the OR must stay inside this condition.
            sql<boolean>`(cm.last_read_message_id is null or coalesce(
              (m.created_at, m.id) > (select r.created_at, r.id from messages r
                                       where r.id = cm.last_read_message_id),
              m.id > cm.last_read_message_id))`,
          ),
      ),
    )
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** Leads in stage `new`, not deleted (the Leads tile badge, spec-v2 §5 / §4.3). */
export async function countNewLeads(db: Executor, advocateId: string): Promise<number> {
  const row = await db
    .selectFrom('leads')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('advocate_id', '=', advocateId)
    .where('stage', '=', 'new')
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

export async function countPendingConsultations(db: Executor, advocateId: string): Promise<number> {
  const row = await db
    .selectFrom('consultation_requests')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('advocate_id', '=', advocateId)
    .where('status', '=', 'pending')
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** bigint columns arrive as strings from pg; byte counts stay well inside Number's safe range. */
export async function getStorage(
  db: Executor,
  userId: string,
): Promise<{ bytesUsed: number; quotaBytes: number }> {
  const row = await db
    .selectFrom('storage_usage')
    .select(['bytes_used', 'quota_bytes'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return {
    bytesUsed: row ? Number(row.bytes_used) : 0,
    quotaBytes: row ? Number(row.quota_bytes) : FREE_QUOTA_BYTES,
  };
}

import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

/** Own rows only: every query is scoped by user_id. Ids are UUID v7, so id order = time order. */

export async function listNotifications(
  db: Executor,
  userId: string,
  opts: { beforeId?: string; limit: number; unread?: boolean },
) {
  let q = db
    .selectFrom('notifications')
    .select([
      'id',
      'type',
      'title',
      'body',
      'data',
      'deep_link',
      'priority',
      'read_at',
      'created_at',
    ])
    .where('user_id', '=', userId)
    .where('in_list', '=', true);
  if (opts.unread) q = q.where('read_at', 'is', null);
  if (opts.beforeId) q = q.where('id', '<', opts.beforeId);
  return q
    .orderBy('id', 'desc')
    .limit(opts.limit + 1)
    .execute();
}

export async function countUnread(db: Executor, userId: string): Promise<number> {
  const row = await db
    .selectFrom('notifications')
    .select(sql<string>`count(*)`.as('n'))
    .where('user_id', '=', userId)
    .where('in_list', '=', true)
    .where('read_at', 'is', null)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** Marks the caller's unread rows read; ids of other users are simply not matched. */
export async function markRead(
  db: Executor,
  userId: string,
  target: { ids: string[] } | { all: true },
): Promise<number> {
  let q = db
    .updateTable('notifications')
    .set({ read_at: new Date(), updated_at: new Date() })
    .where('user_id', '=', userId)
    .where('in_list', '=', true)
    .where('read_at', 'is', null);
  if ('ids' in target) q = q.where('id', 'in', target.ids);
  const result = await q.executeTakeFirst();
  return Number(result.numUpdatedRows);
}

export async function getPrefs(db: Executor, userId: string) {
  return db
    .selectFrom('notification_prefs')
    .select(['type', 'push'])
    .where('user_id', '=', userId)
    .execute();
}

export async function getSettings(db: Executor, userId: string) {
  return db
    .selectFrom('notification_settings')
    .select('show_details_on_lock_screen')
    .where('user_id', '=', userId)
    .executeTakeFirst();
}

export async function upsertPrefs(
  db: Executor,
  userId: string,
  items: { type: string; push: boolean }[],
) {
  if (items.length === 0) return;
  await db
    .insertInto('notification_prefs')
    .values(items.map((i) => ({ user_id: userId, type: i.type, push: i.push })))
    .onConflict((oc) =>
      oc.columns(['user_id', 'type']).doUpdateSet({
        push: (eb) => eb.ref('excluded.push'),
        updated_at: new Date(),
      }),
    )
    .execute();
}

export async function upsertSettings(db: Executor, userId: string, showDetails: boolean) {
  await db
    .insertInto('notification_settings')
    .values({ user_id: userId, show_details_on_lock_screen: showDetails })
    .onConflict((oc) =>
      oc.column('user_id').doUpdateSet({
        show_details_on_lock_screen: showDetails,
        updated_at: new Date(),
      }),
    )
    .execute();
}

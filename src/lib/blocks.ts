import { sql, type RawBuilder } from 'kysely';
import type { Executor } from '../modules/auth/auth.repo.js';

/**
 * "Not blocked either way" filter (plans/00-architecture.md: blocks are respected from day one).
 * `otherColumn` is a trusted SQL column reference such as `u.id`; `me` is the caller's id.
 *
 * It also keeps test accounts and real accounts apart (`users.is_test_account`): a test account
 * and a real one are treated exactly like a block either way, so every place that matches people
 * (nearby, search, SOS, open requests, consultations, careers, chat, bar directory, proxy, feed)
 * never mixes the two.
 */
export function notBlockedSql(me: string, otherColumn: string): RawBuilder<boolean> {
  const other = sql.ref(otherColumn);
  return sql<boolean>`(not exists (
    select 1 from blocks b
    where (b.blocker_id = ${me}::uuid and b.blocked_id = ${other})
       or (b.blocker_id = ${other} and b.blocked_id = ${me}::uuid)
  ) and ${sameWorldSql(me, otherColumn)})`;
}

/** The other user (`otherColumn`, a users.id reference) is test exactly when `me` is test. */
export function sameWorldSql(me: string, otherColumn: string): RawBuilder<boolean> {
  return sql<boolean>`not exists (
    select 1 from users tw_me, users tw_other
    where tw_me.id = ${me}::uuid and tw_other.id = ${sql.ref(otherColumn)}
      and tw_me.is_test_account <> tw_other.is_test_account
  )`;
}

/** One test account and one real account. */
export async function differentWorlds(db: Executor, a: string, b: string): Promise<boolean> {
  const rows = await db
    .selectFrom('users')
    .select('is_test_account')
    .where('id', 'in', [a, b])
    .execute();
  return new Set(rows.map((r) => r.is_test_account)).size > 1;
}

/** True when either user has blocked the other, or one is a test account and the other isn't. */
export async function isBlockedEitherWay(db: Executor, a: string, b: string): Promise<boolean> {
  if (a !== b && (await differentWorlds(db, a, b))) return true;
  const row = await db
    .selectFrom('blocks')
    .select('blocker_id')
    .where((eb) =>
      eb.or([
        eb.and([eb('blocker_id', '=', a), eb('blocked_id', '=', b)]),
        eb.and([eb('blocker_id', '=', b), eb('blocked_id', '=', a)]),
      ]),
    )
    .executeTakeFirst();
  return row !== undefined;
}

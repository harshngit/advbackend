import { sql, type RawBuilder } from 'kysely';
import type { Executor } from '../modules/auth/auth.repo.js';

/**
 * "Not blocked either way" filter (plans/00-architecture.md: blocks are respected from day one).
 * `otherColumn` is a trusted SQL column reference such as `u.id`; `me` is the caller's id.
 */
export function notBlockedSql(me: string, otherColumn: string): RawBuilder<boolean> {
  const other = sql.ref(otherColumn);
  return sql<boolean>`not exists (
    select 1 from blocks b
    where (b.blocker_id = ${me}::uuid and b.blocked_id = ${other})
       or (b.blocker_id = ${other} and b.blocked_id = ${me}::uuid)
  )`;
}

/** True when either user has blocked the other. */
export async function isBlockedEitherWay(db: Executor, a: string, b: string): Promise<boolean> {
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

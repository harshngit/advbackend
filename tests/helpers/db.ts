import { sql } from 'kysely';
import { db } from '../../src/db/kysely.js';
import { redis } from '../../src/lib/redis.js';

const KEEP = new Set(['schema_migrations', 'spatial_ref_sys']);
let tables: string[] | undefined;

/**
 * Empties every application table and the test Redis DB. Call in beforeEach of integration tests.
 * DELETE with FK triggers paused (session_replication_role = replica) is much faster than TRUNCATE
 * for the handful of rows a test creates.
 */
export async function resetState(): Promise<void> {
  if (!tables) {
    const { rows } = await sql<{ tablename: string }>`
      select c.relname as tablename
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
    `.execute(db);
    tables = rows.map((r) => r.tablename).filter((t) => !KEEP.has(t));
  }
  const list = tables;
  await db.transaction().execute(async (trx) => {
    await sql`set local session_replication_role = replica`.execute(trx);
    for (const table of list) await sql`delete from ${sql.table(table)}`.execute(trx);
  });
  await redis.flushdb();
}

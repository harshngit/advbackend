import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

/** Escape LIKE wildcards so user text is matched literally. */
function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Active courts sorted by name (then id), keyset-paginated: `after` is the last (name, id) seen.
 * Fetches limit + 1 rows so the caller can tell whether another page exists.
 */
export async function listActiveCourts(
  db: Executor,
  opts: { q?: string; after?: { name: string; id: string }; limit: number },
) {
  let query = db
    .selectFrom('courts')
    .select(['id', 'name', 'kind', 'district', 'state'])
    .where('is_active', '=', true);
  if (opts.q) {
    const pattern = `%${likeEscape(opts.q)}%`;
    query = query.where((eb) =>
      eb.or([
        eb('name', 'ilike', pattern),
        eb('district', 'ilike', pattern),
        eb('state', 'ilike', pattern),
      ]),
    );
  }
  if (opts.after) {
    const { name, id } = opts.after;
    query = query.where(sql<boolean>`(name, id) > (${name}, ${id}::uuid)`);
  }
  return query
    .orderBy('name')
    .orderBy('id')
    .limit(opts.limit + 1)
    .execute();
}

import { db } from '../../db/kysely.js';
import { AppError } from '../../lib/errors.js';
import * as repo from './courts.repo.js';
import type { CourtItem, ListCourtsQuery } from './courts.schemas.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(row: { name: string; id: string }): string {
  return Buffer.from(JSON.stringify([row.name, row.id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { name: string; id: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      UUID.test(value[1])
    ) {
      return { name: value[0], id: value[1] };
    }
  } catch {
    // fall through
  }
  throw AppError.validation([
    { location: 'query', path: 'cursor', message: 'Invalid cursor.', code: 'invalid_string' },
  ]);
}

/**
 * Court picker list (enrolment "primary court"). Sorted alphabetically by name, not newest first:
 * this is a directory lookup, not a feed.
 */
export async function listCourts(
  query: ListCourtsQuery,
): Promise<{ items: CourtItem[]; nextCursor: string | null }> {
  const rows = await repo.listActiveCourts(db, {
    q: query.q || undefined,
    after: query.cursor ? decodeCursor(query.cursor) : undefined,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind as CourtItem['kind'],
      district: r.district,
      state: r.state,
    })),
    nextCursor: rows.length > query.limit && last ? encodeCursor(last) : null,
  };
}

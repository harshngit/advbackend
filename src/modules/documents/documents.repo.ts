import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

/** A document joined with its file (mime, scan status). */
const itemQuery = (db: Executor) =>
  db
    .selectFrom('documents as d')
    .innerJoin('files as f', 'f.id', 'd.file_id')
    .select([
      'd.id',
      'd.owner_id',
      'd.file_id',
      'd.case_id',
      'd.name',
      'd.kind',
      'd.folder',
      'd.access',
      'd.pages',
      'd.size_bytes',
      'd.created_at',
      'd.updated_at',
      'f.mime',
      'f.scan_status',
    ])
    .where('d.deleted_at', 'is', null);

export type DocumentRow = NonNullable<Awaited<ReturnType<typeof findOwnDocument>>>;

export async function findOwnDocument(
  db: Executor,
  ownerId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
) {
  let q = itemQuery(db).where('d.id', '=', id).where('d.owner_id', '=', ownerId);
  if (options.forUpdate) q = q.forUpdate('d');
  return q.executeTakeFirst();
}

export async function insertDocument(
  db: Executor,
  values: {
    owner_id: string;
    file_id: string;
    case_id: string | null;
    name: string;
    kind: string;
    folder: string;
    access: string;
    size_bytes: number;
  },
): Promise<string> {
  const row = await db
    .insertInto('documents')
    .values(values)
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function updateDocument(
  db: Executor,
  id: string,
  set: Partial<{ name: string; folder: string; access: string; case_id: string | null }>,
): Promise<void> {
  await db
    .updateTable('documents')
    .set({ ...set, updated_at: new Date() })
    .where('id', '=', id)
    .execute();
}

/**
 * Removes the row. Not a soft delete: documents.file_id is REFERENCES files ON DELETE RESTRICT,
 * so a kept row would stop the file cleanup from removing the soft-deleted file.
 */
export async function deleteDocument(db: Executor, id: string): Promise<void> {
  await db.deleteFrom('documents').where('id', '=', id).execute();
}

export interface DocumentFilters {
  ownerId: string;
  caseId?: string;
  folder?: string;
  access?: string;
}

/** Newest first (UUIDv7 id order). Fetches limit + 1. */
export async function listDocuments(
  db: Executor,
  f: DocumentFilters & { afterId?: string; limit: number },
): Promise<DocumentRow[]> {
  let q = itemQuery(db).where('d.owner_id', '=', f.ownerId);
  if (f.caseId) q = q.where('d.case_id', '=', f.caseId);
  if (f.folder) q = q.where('d.folder', '=', f.folder);
  if (f.access) q = q.where('d.access', '=', f.access);
  if (f.afterId) q = q.where('d.id', '<', f.afterId);
  return q
    .orderBy('d.id', 'desc')
    .limit(f.limit + 1)
    .execute();
}

/** Documents per folder for the same filters except folder (the vault's folder tiles). */
export async function folderCounts(
  db: Executor,
  f: Omit<DocumentFilters, 'folder'>,
): Promise<Record<string, number>> {
  let q = db
    .selectFrom('documents')
    .select(['folder', sql<number>`count(*)::int`.as('n')])
    .where('owner_id', '=', f.ownerId)
    .where('deleted_at', 'is', null);
  if (f.caseId) q = q.where('case_id', '=', f.caseId);
  if (f.access) q = q.where('access', '=', f.access);
  const rows = await q.groupBy('folder').execute();
  return Object.fromEntries(rows.map((r) => [r.folder, r.n]));
}

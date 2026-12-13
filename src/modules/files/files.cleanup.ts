import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import { logger } from '../../lib/logger.js';
import { isStorageConfigured, removeStored, sweepTempFiles } from '../../lib/storage.js';

/**
 * File cleanup (run by cron through src/scripts/cleanup-files.ts):
 *   1. uploads never confirmed (`pending`) for more than 24 h: stored object (if any) and row removed;
 *   2. soft-deleted files: stored object removed, then the row;
 *   3. expired Idempotency-Key rows;
 *   4. `.tmp` upload leftovers older than 1 h.
 * Without storage settings nothing is removed (rows stay until the files can be deleted too).
 * Safe to run repeatedly; deleting an object that is already gone is not an error.
 */
const BATCH = 200;
export const PENDING_MAX_AGE_HOURS = 24;
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;

interface Candidate {
  id: string;
  bucket: string;
  key: string;
}

export interface CleanupReport {
  stalePending: { removed: number; failed: number };
  softDeleted: { removed: number; failed: number };
  idempotencyKeys: number;
  tempFiles: number;
}

async function sweep(
  load: (afterId: string | null) => Promise<Candidate[]>,
): Promise<{ removed: number; failed: number }> {
  let removed = 0;
  let failed = 0;
  let afterId: string | null = null;
  for (;;) {
    const rows = await load(afterId);
    for (const row of rows) {
      try {
        await removeStored(row);
        await db.deleteFrom('files').where('id', '=', row.id).execute();
        removed += 1;
      } catch (err) {
        failed += 1;
        logger.warn({ err, fileId: row.id }, 'file cleanup: could not remove file');
      }
    }
    if (rows.length < BATCH) break;
    afterId = rows[rows.length - 1]?.id ?? null;
  }
  return { removed, failed };
}

export async function runFileCleanup(): Promise<CleanupReport> {
  const filesOn = isStorageConfigured();
  if (!filesOn) logger.warn('file cleanup: storage is not configured; skipping stored files');
  const none = async () => ({ removed: 0, failed: 0 });

  const stalePending = !filesOn
    ? await none()
    : await sweep((afterId) => {
        let q = db
          .selectFrom('files')
          .select(['id', 'bucket', 'key'])
          .where('upload_status', '=', 'pending')
          .where('deleted_at', 'is', null)
          .where(
            'created_at',
            '<',
            sql<Date>`now() - make_interval(hours => ${PENDING_MAX_AGE_HOURS})`,
          );
        if (afterId) q = q.where('id', '>', afterId);
        return q.orderBy('id').limit(BATCH).execute();
      });

  const softDeleted = !filesOn
    ? await none()
    : await sweep((afterId) => {
        let q = db
          .selectFrom('files')
          .select(['id', 'bucket', 'key'])
          .where('deleted_at', 'is not', null);
        if (afterId) q = q.where('id', '>', afterId);
        return q.orderBy('id').limit(BATCH).execute();
      });

  const keys = await db
    .deleteFrom('idempotency_keys')
    .where('expires_at', '<=', sql<Date>`now()`)
    .executeTakeFirst();

  const tempFiles = await sweepTempFiles(TEMP_MAX_AGE_MS);

  return {
    stalePending,
    softDeleted,
    idempotencyKeys: Number(keys.numDeletedRows),
    tempFiles,
  };
}

import { sql } from 'kysely';
import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { logger } from '../../lib/logger.js';
import { insertAudit } from '../audit/audit.repo.js';
import * as filesRepo from '../files/files.repo.js';

/**
 * Verification document retention (spec-v1 §12: "verification documents deleted 180 days after
 * decision"). Run daily by cron through src/scripts/verification-retention.ts.
 *
 * For each approved / rejected submission decided more than 180 days ago whose documents are still
 * kept: the 4 files' hashes go into `file_hashes`, `documents_purged_at` is set, and each file is
 * soft-deleted unless something else still uses it (e.g. a later submission that carried it over).
 * The file cleanup then removes the bytes. The decision, reviewer, roll check and dates stay.
 * Safe to run repeatedly.
 */
export const VERIFICATION_RETENTION_DAYS = 180;
const BATCH = 100;

const DOCUMENTS = {
  photo: 'photo_file_id',
  certificate: 'certificate_file_id',
  idFront: 'id_front_file_id',
  idBack: 'id_back_file_id',
} as const;

export interface RetentionReport {
  submissions: number;
  filesDeleted: number;
  filesKept: number;
}

export async function runVerificationRetention(
  options: { days?: number } = {},
): Promise<RetentionReport> {
  const days = options.days ?? VERIFICATION_RETENTION_DAYS;
  const report: RetentionReport = { submissions: 0, filesDeleted: 0, filesKept: 0 };

  for (;;) {
    const ids = await db
      .selectFrom('verification_submissions')
      .select('id')
      .where('status', 'in', ['approved', 'rejected'])
      .where('documents_purged_at', 'is', null)
      .where('reviewed_at', '<', sql<Date>`now() - make_interval(days => ${days})`)
      .orderBy('reviewed_at')
      .limit(BATCH)
      .execute();
    if (ids.length === 0) break;

    for (const { id } of ids) {
      await db.transaction().execute(async (trx) => {
        const sub = await trx
          .selectFrom('verification_submissions')
          .selectAll()
          .where('id', '=', id)
          .where('documents_purged_at', 'is', null)
          .forUpdate()
          .executeTakeFirst();
        if (!sub) return;

        const hashes: Record<string, unknown> = {};
        const fileIds: string[] = [];
        for (const [key, col] of Object.entries(DOCUMENTS)) {
          const fileId = sub[col];
          if (!fileId) continue;
          const file = await trx
            .selectFrom('files')
            .select(['id', 'sha256', 'size_bytes', 'mime'])
            .where('id', '=', fileId)
            .executeTakeFirst();
          hashes[key] = file
            ? { fileId, sha256: file.sha256, sizeBytes: Number(file.size_bytes), mime: file.mime }
            : { fileId, sha256: null, sizeBytes: null, mime: null };
          fileIds.push(fileId);
        }

        // Mark first, so isAttached() no longer counts this submission.
        await trx
          .updateTable('verification_submissions')
          .set({
            documents_purged_at: new Date(),
            file_hashes: JSON.stringify(hashes) as unknown as Json,
            updated_at: new Date(),
          })
          .where('id', '=', id)
          .execute();

        let deleted = 0;
        let kept = 0;
        for (const fileId of new Set(fileIds)) {
          if (await filesRepo.isAttached(trx, fileId)) {
            kept += 1;
          } else {
            await filesRepo.softDelete(trx, fileId);
            deleted += 1;
          }
        }
        await insertAudit(trx, {
          actorType: 'system',
          actorId: null,
          action: 'verification.documents_purged',
          targetType: 'verification_submission',
          targetId: id,
          meta: { advocateId: sub.advocate_id, filesDeleted: deleted, filesKept: kept, days },
        });
        report.submissions += 1;
        report.filesDeleted += deleted;
        report.filesKept += kept;
      });
    }
    if (ids.length < BATCH) break;
  }
  if (report.submissions > 0) logger.info(report, 'verification retention: documents purged');
  return report;
}

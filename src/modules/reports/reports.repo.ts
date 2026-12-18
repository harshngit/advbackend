import type { Executor } from '../auth/auth.repo.js';
import type { REPORT_TARGETS } from './reports.schemas.js';
import { isAttached } from '../files/files.repo.js';
import { releaseFile } from '../files/files.service.js';

/** User reports (table `reports`). SOS false alerts keep their own flow (Module 11). */
export interface NewReport {
  reporterId: string;
  targetType: (typeof REPORT_TARGETS)[number];
  targetId: string;
  reason: string;
  note: string | null;
  /** What was reported, as ciphertext, kept until the report is resolved. */
  evidenceBody?: string | null;
  evidenceFileId?: string | null;
}

/** One report per person and target: reporting again returns the first one. */
export async function insertReport(
  trx: Executor,
  r: NewReport,
): Promise<{ id: string; created: boolean }> {
  const row = await trx
    .insertInto('reports')
    .values({
      reporter_id: r.reporterId,
      target_type: r.targetType,
      target_id: r.targetId,
      reason: r.reason,
      note: r.note,
      evidence_body: r.evidenceBody ?? null,
      evidence_file_id: r.evidenceFileId ?? null,
    })
    .onConflict((oc) => oc.columns(['reporter_id', 'target_type', 'target_id']).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (row) return { id: row.id, created: true };
  const first = await trx
    .selectFrom('reports')
    .select('id')
    .where('reporter_id', '=', r.reporterId)
    .where('target_type', '=', r.targetType)
    .where('target_id', '=', r.targetId)
    .executeTakeFirstOrThrow();
  return { id: first.id, created: false };
}

/** Frees a file its message no longer uses, unless an open report still needs it. */
export async function releaseUnlessReported(trx: Executor, fileId: string): Promise<void> {
  if (!(await isAttached(trx, fileId))) await releaseFile(trx, fileId);
}

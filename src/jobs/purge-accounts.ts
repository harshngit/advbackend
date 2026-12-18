import { sql } from 'kysely';
import { RETENTION } from '../config/retention.js';
import { db } from '../db/kysely.js';
import { logger } from '../lib/logger.js';
import { insertAudit } from '../modules/audit/audit.repo.js';
import type { Executor } from '../modules/auth/auth.repo.js';
import { eraseCvsOfPoster } from '../modules/careers/careers.applications.js';
import { repairGroupOwners } from '../modules/chat/chat.groups.js';
import { deleteEmptyThreads, eraseMessagesOf } from '../modules/chat/chat.threads.js';
import { forgetFeedActivityOf } from '../modules/feed/feed.service.js';
import { releaseAcceptedBy } from '../modules/proxy/proxy.service.js';
import { summarizeIncidentsOf } from '../modules/sos/sos.retention.js';

/**
 * Account purge (spec-v1 §12, plans/09-notifications.md §2.1). A user is erased when their deletion
 * was asked (DELETE /v1/me, or an admin delete) more than RETENTION.deletedAccountsDays ago, and an
 * admin delete (deleted_at) is also that old (the restore window has passed). Signing in again
 * clears a user's own request, so those are never purged.
 *
 * Every table that references users cascades or sets null (checked against 001_schema.sql):
 * the user's own data goes with the row; shared rows (case client link, chat sender, files owner)
 * keep the row with the id set to null. The user's files are soft-deleted first so the file cleanup
 * removes their bytes. What they wrote in chats is erased (the other side sees "Deleted user ·
 * message removed"); chats with nobody left are deleted. Each user in its own transaction; one
 * failure doesn't stop the others.
 */
const days = RETENTION.deletedAccountsDays;
const cutoff = sql<Date>`now() - make_interval(days => ${days})`;

function due(executor: Executor) {
  return executor
    .selectFrom('users')
    .where('deletion_requested_at', 'is not', null)
    .where('deletion_requested_at', '<=', cutoff)
    .where((eb) => eb.or([eb('deleted_at', 'is', null), eb('deleted_at', '<=', cutoff)]));
}

export async function countAccountsToPurge(): Promise<{ count: number; sampleIds: string[] }> {
  const [count, sample] = await Promise.all([
    due(db)
      .select(sql<string>`count(*)`.as('n'))
      .executeTakeFirstOrThrow(),
    due(db).select('id').orderBy('deletion_requested_at').limit(20).execute(),
  ]);
  return { count: Number(count.n), sampleIds: sample.map((r) => r.id) };
}

export async function purgeAccounts(): Promise<{ purged: number; failed: number }> {
  const ids = await due(db).select('id').orderBy('deletion_requested_at').limit(500).execute();
  let purged = 0;
  let failed = 0;
  for (const { id } of ids) {
    try {
      const done = await db.transaction().execute(async (trx) => {
        const user = await due(trx)
          .select(['id', 'role'])
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!user) return false;
        await eraseAccount(trx, user, { days });
        return true;
      });
      if (done) purged += 1;
    } catch (err) {
      failed += 1;
      logger.error({ err, userId: id }, 'account purge failed for one user');
    }
  }
  return { purged, failed };
}

/** Erases one account (in the caller's transaction) exactly like the 30-day purge. */
async function eraseAccount(
  trx: Executor,
  user: { id: string; role: string },
  meta: Record<string, unknown>,
): Promise<void> {
  const id = user.id;
  await trx
    .updateTable('files')
    .set({ deleted_at: new Date(), updated_at: new Date() })
    .where('owner_id', '=', id)
    .where('deleted_at', 'is', null)
    // A file in an open report stays until a moderator decides (then it is released).
    .where(
      sql<boolean>`not exists (
        select 1 from reports r where r.evidence_file_id = files.id)`,
    )
    .execute();
  // SOS incidents they raised: an anonymous summary is kept 7 years (the rows cascade).
  const sosSummaries = await summarizeIncidentsOf(trx, id);
  // CVs other people sent to their job listings (the listings cascade with the user).
  await eraseCvsOfPoster(trx, id);
  // Proxy requests they accepted reopen (or count as done); theirs go with the user row.
  await releaseAcceptedBy(trx, id);
  // Feed / network rows go by FK cascade; fix the counters they leave on other people first.
  await forgetFeedActivityOf(trx, id);
  const threads = await eraseMessagesOf(trx, id);
  await trx.deleteFrom('users').where('id', '=', id).execute();
  const emptyThreads = await deleteEmptyThreads(trx, threads);
  await repairGroupOwners(trx, threads);
  await insertAudit(trx, {
    actorType: 'system',
    actorId: null,
    action: 'user.purged',
    targetType: 'user',
    targetId: id,
    meta: { role: user.role, ...meta, sosSummaries, emptyThreads },
  });
}

/**
 * Script `test-account-delete`: erases TEST accounts at once (no 30-day wait), one transaction
 * each. A real account is never touched (the flag is checked under the row lock).
 */
export async function purgeTestAccount(id: string): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const user = await trx
      .selectFrom('users')
      .select(['id', 'role'])
      .where('id', '=', id)
      .where('is_test_account', '=', true)
      .forUpdate()
      .executeTakeFirst();
    if (!user) return false;
    await eraseAccount(trx, user, { testAccount: true });
    return true;
  });
}

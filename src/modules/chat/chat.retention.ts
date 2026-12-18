import { sql } from 'kysely';
import { RETENTION } from '../../config/retention.js';
import { db } from '../../db/kysely.js';
import { releaseFile } from '../files/files.service.js';

/**
 * Job `purge.chat` (plans/16-chat.md): a safety net behind the account purge and delete-for-everyone.
 *  1. chats nobody is in any more (SOS chats go with their incident);
 *  2. text left on messages whose sender's account is gone;
 *  3. chat uploads never sent, or no longer used by a message or an open report.
 */
const emptyThreads = () =>
  db
    .selectFrom('chat_threads as t')
    .select('t.id')
    .where('t.kind', '!=', 'sos')
    .where(sql<boolean>`not exists (select 1 from chat_members cm where cm.thread_id = t.id)`);

const leftovers = () =>
  db
    .selectFrom('messages')
    .select('id')
    .where('sender_id', 'is', null)
    .where('kind', '!=', 'system')
    .where((eb) => eb.or([eb('body', 'is not', null), eb('file_id', 'is not', null)]));

const unusedFiles = () =>
  db
    .selectFrom('files as f')
    .select('f.id')
    .where('f.purpose', 'in', ['chat', 'chat_voice', 'chat_group_photo'])
    .where('f.upload_status', '=', 'uploaded')
    .where('f.deleted_at', 'is', null)
    .where(
      'f.completed_at',
      '<',
      sql<Date>`now() - make_interval(days => ${RETENTION.unusedChatFilesDays})`,
    )
    .where(sql<boolean>`not exists (select 1 from messages m where m.file_id = f.id)`)
    .where(sql<boolean>`not exists (select 1 from chat_threads t where t.photo_file_id = f.id)`)
    .where(sql<boolean>`not exists (select 1 from reports r where r.evidence_file_id = f.id)`);

export async function countChatToPurge() {
  const [threads, messages, files] = await Promise.all([
    emptyThreads().execute(),
    leftovers().execute(),
    unusedFiles().execute(),
  ]);
  return {
    wouldDeleteThreads: threads.length,
    wouldEraseMessages: messages.length,
    wouldDeleteFiles: files.length,
  };
}

export async function purgeChat() {
  const threads = await db
    .deleteFrom('chat_threads')
    .where('id', 'in', emptyThreads())
    .executeTakeFirst();
  const messages = await db
    .updateTable('messages')
    .set({
      body: null,
      body_encrypted: false,
      file_id: null,
      deleted_at: sql<Date>`coalesce(deleted_at, now())`,
    })
    .where('id', 'in', leftovers())
    .executeTakeFirst();
  const files = await unusedFiles().limit(5000).execute();
  for (const f of files) await db.transaction().execute((trx) => releaseFile(trx, f.id));
  return {
    deletedThreads: Number(threads.numDeletedRows),
    erasedMessages: Number(messages.numUpdatedRows),
    deletedFiles: files.length,
  };
}

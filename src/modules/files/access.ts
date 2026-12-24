import type { UserRole } from '../../lib/jwt.js';
import type { Executor } from '../auth/auth.repo.js';
import { sql } from 'kysely';
import { notBlockedSql } from '../../lib/blocks.js';
import { canReadApplicationCv } from '../careers/careers.applications.js';
import { feedOpenFor } from '../feed/feed.gate.js';
import { clientCanReadDocumentFile } from '../cases/case-access.js';
import { canReadGroupPhoto, canReadMessageFile } from '../chat/chat.repo.js';
import { isPublishedUpdateFile } from '../library/library.service.js';
import type { FileRow } from './files.repo.js';
import { PURPOSES, type PurposeRule } from './purposes.js';

/**
 * Who may download a file (GET /v1/files/:id/url), in one place (plans/00-architecture.md §3.3).
 * A caller may read a file when ANY rule says yes; otherwise the route answers 404.
 * Note voice (Module 13) is
 * owner only: the uploader rule below covers it (only the owner can attach their own file).
 */
export interface FileReader {
  userId: string;
  role: UserRole;
}

type ReadRule = (db: Executor, reader: FileReader, file: FileRow) => Promise<boolean> | boolean;

const RULES: ReadRule[] = [
  // Module 20a: the PDF of a published legal update, for every signed-in user.
  (db, _reader, file) =>
    (file.purpose === 'legal_update' || file.purpose === 'blog_cover') &&
    isPublishedUpdateFile(db, file.id),
  // The uploader.
  (_db, reader, file) => file.owner_id === reader.userId,
  // Purposes any signed-in user may see once uploaded (profile photos).
  (_db, _reader, file) =>
    (PURPOSES as Record<string, PurposeRule | undefined>)[file.purpose]?.readableByAnyUser ===
      true && file.upload_status === 'uploaded',
  // A client: documents marked `client` on a live case shared with them (spec-v1 §8.5).
  (db, reader, file) =>
    reader.role === 'client' &&
    file.purpose === 'document' &&
    clientCanReadDocumentFile(db, reader.userId, file.id),
  // Module 16c: a group's photo, for its current members.
  (db, reader, file) =>
    file.purpose === 'chat_group_photo' && canReadGroupPhoto(db, reader.userId, file.id),
  // Members of a chat with a message (not deleted) that uses it.
  (db, reader, file) =>
    (file.purpose === 'chat' || file.purpose === 'chat_voice') &&
    canReadMessageFile(db, reader.userId, file.id),
  // Module 18b: a post's photo (18d: or its video + thumbnail), for advocates who can see the
  // post (feed open for them).
  (db, reader, file) =>
    reader.role === 'advocate' &&
    (file.purpose === 'post_media' ||
      file.purpose === 'feed_video' ||
      file.purpose === 'feed_video_thumb') &&
    canReadPostMedia(db, reader.userId, file.id),
  // A CV: the poster of the listing it was sent to, while the application is not withdrawn.
  (db, reader, file) =>
    reader.role === 'advocate' &&
    file.purpose === 'resume' &&
    canReadApplicationCv(db, reader.userId, file.id),
];

export async function canReadFile(
  db: Executor,
  reader: FileReader,
  file: FileRow,
): Promise<boolean> {
  for (const rule of RULES) {
    if (await rule(db, reader, file)) return true;
  }
  return false;
}

async function canReadPostMedia(db: Executor, userId: string, fileId: string): Promise<boolean> {
  if (!(await feedOpenFor(userId))) return false;
  const row = await db
    .selectFrom('posts as p')
    .select('p.id')
    .where(sql<boolean>`${fileId}::uuid = any(p.media_file_ids)`)
    .where('p.status', '=', 'published')
    .where('p.deleted_at', 'is', null)
    .where(notBlockedSql(userId, 'p.author_id'))
    .executeTakeFirst();
  return row !== undefined;
}

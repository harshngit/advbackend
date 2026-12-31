import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';

export interface FileRow {
  id: string;
  owner_id: string | null;
  bucket: string;
  key: string;
  mime: string;
  size_bytes: string | number;
  sha256: string | null;
  purpose: string;
  upload_status: string;
  scan_status: string;
  duration_sec: number | null;
  encrypted: boolean;
  encryption_key_version: number | null;
  completed_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
}

const COLUMNS = [
  'id',
  'owner_id',
  'bucket',
  'key',
  'mime',
  'size_bytes',
  'sha256',
  'purpose',
  'upload_status',
  'scan_status',
  'duration_sec',
  'encrypted',
  'encryption_key_version',
  'completed_at',
  'deleted_at',
  'created_at',
] as const;

export async function insertFile(
  db: Executor,
  row: {
    id: string;
    /** null: a file an admin uploaded (no app owner, no quota). */
    ownerId: string | null;
    bucket: string;
    key: string;
    mime: string;
    sizeBytes: number;
    sha256: string;
    purpose: string;
    durationSec: number | null;
    encrypted: boolean;
    keyVersion: number | null;
  },
): Promise<FileRow> {
  return db
    .insertInto('files')
    .values({
      id: row.id,
      owner_id: row.ownerId,
      bucket: row.bucket,
      key: row.key,
      mime: row.mime,
      size_bytes: row.sizeBytes,
      sha256: row.sha256,
      purpose: row.purpose,
      duration_sec: row.durationSec,
      encrypted: row.encrypted,
      encryption_key_version: row.keyVersion,
    })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
}

/** A file that hasn't been deleted, or undefined. `forUpdate` locks the row in a transaction. */
export async function findLiveFile(
  db: Executor,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<FileRow | undefined> {
  let q = db
    .selectFrom('files')
    .select(COLUMNS)
    .where('id', '=', id)
    .where('deleted_at', 'is', null);
  if (options.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

export async function markUploaded(db: Executor, id: string): Promise<FileRow> {
  return db
    .updateTable('files')
    .set({ upload_status: 'uploaded', completed_at: new Date(), updated_at: new Date() })
    .where('id', '=', id)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
}

/** Soft delete: the cleanup script removes the stored bytes later. */
export async function softDelete(db: Executor, id: string): Promise<void> {
  await db
    .updateTable('files')
    .set({ deleted_at: new Date(), updated_at: new Date() })
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .execute();
}

export async function getUsage(
  db: Executor,
  userId: string,
): Promise<{ bytesUsed: number; quotaBytes: number } | undefined> {
  const row = await db
    .selectFrom('storage_usage')
    .select(['bytes_used', 'quota_bytes'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return row
    ? { bytesUsed: Number(row.bytes_used), quotaBytes: Number(row.quota_bytes) }
    : undefined;
}

/**
 * Adds `bytes` to the user's usage only if it stays within `quotaBytes` (checked and written in
 * one statement, so parallel uploads can't both slip past the limit). Returns false if over.
 */
export async function addUsageWithinQuota(
  db: Executor,
  userId: string,
  bytes: number,
  quotaBytes: number,
): Promise<boolean> {
  const result = await db
    .updateTable('storage_usage')
    .set({
      bytes_used: sql`bytes_used + ${bytes}`,
      updated_at: new Date(),
    })
    .where('user_id', '=', userId)
    .where(sql<boolean>`bytes_used + ${bytes} <= ${quotaBytes}`)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

/** Gives space back (never below zero). */
export async function subtractUsage(db: Executor, userId: string, bytes: number): Promise<void> {
  await db
    .updateTable('storage_usage')
    .set({
      bytes_used: sql`greatest(bytes_used - ${bytes}, 0)`,
      updated_at: new Date(),
    })
    .where('user_id', '=', userId)
    .execute();
}

/**
 * True when any live feature row points at this file. Keep in step with every `REFERENCES files`
 * column in the migrations (notes included, Module 13). Soft-deleted rows don't count,
 * so a deleted document frees its file.
 */
export async function isAttached(db: Executor, fileId: string): Promise<boolean> {
  const { rows } = await sql<{ attached: boolean }>`
    select (
         exists (select 1 from users where avatar_file_id = ${fileId}::uuid)
      or exists (select 1 from verification_submissions
                 where documents_purged_at is null
                   and ${fileId}::uuid in (photo_file_id, certificate_file_id, id_front_file_id, id_back_file_id))
      or exists (select 1 from digital_ids where photo_file_id = ${fileId}::uuid)
      or exists (select 1 from sos_incidents where report_file_id = ${fileId}::uuid)
      -- The SOS message's audio note.
      or exists (select 1 from sos_incidents where message_audio_file_id = ${fileId}::uuid)
      -- The SOS message photos, video and its still image.
      or exists (select 1 from sos_incidents where ${fileId}::uuid = any(message_image_file_ids))
      or exists (select 1 from sos_incidents where message_video_file_id = ${fileId}::uuid)
      or exists (select 1 from sos_incidents where message_video_thumb_file_id = ${fileId}::uuid)
      or exists (select 1 from documents where file_id = ${fileId}::uuid and deleted_at is null)
      or exists (select 1 from messages where file_id = ${fileId}::uuid)
      -- Module 16c: a group chat's photo.
      or exists (select 1 from chat_threads where photo_file_id = ${fileId}::uuid)
      or exists (select 1 from posts where ${fileId}::uuid = any(media_file_ids))
      or exists (select 1 from job_applications where resume_file_id = ${fileId}::uuid)
      or exists (select 1 from resumes where file_id = ${fileId}::uuid)
      or exists (select 1 from bare_acts where file_id = ${fileId}::uuid)
      -- Module 20a: an update's PDF.
      or exists (select 1 from legal_updates where file_id = ${fileId}::uuid)
      -- Module 20d: a blog's cover.
      or exists (select 1 from legal_updates where cover_file_id = ${fileId}::uuid)
      or exists (select 1 from broadcast_lists where source_file_id = ${fileId}::uuid)
      or exists (select 1 from broadcasts where attachment_file_id = ${fileId}::uuid)
      -- Module 13: a note's voice, also while the note is deleted but still restorable.
      or exists (select 1 from notes where voice_file_id = ${fileId}::uuid)
      -- Module 16: kept for an open report (cleared when it is resolved).
      or exists (select 1 from reports where evidence_file_id = ${fileId}::uuid)
    ) as attached
  `.execute(db);
  return rows[0]?.attached ?? false;
}

/** For the avatar in the shared user serializer. */
export async function findAvatarObject(db: Executor, fileId: string): Promise<FileRow | undefined> {
  return db
    .selectFrom('files')
    .select(COLUMNS)
    .where('id', '=', fileId)
    .where('deleted_at', 'is', null)
    .where('upload_status', '=', 'uploaded')
    .where('scan_status', '!=', 'infected')
    .executeTakeFirst();
}

/** Every account gets a storage_usage row at signup; this covers accounts created before that. */
export async function ensureUsageRow(db: Executor, userId: string): Promise<void> {
  await db
    .insertInto('storage_usage')
    .values({ user_id: userId })
    .onConflict((oc) => oc.column('user_id').doNothing())
    .execute();
}

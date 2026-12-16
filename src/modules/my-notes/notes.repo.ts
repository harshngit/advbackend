import { sql, type Selectable } from 'kysely';
import { RETENTION } from '../../config/retention.js';
import type { Notes } from '../../db/types.js';
import { prefixTsQuery } from '../../lib/search.js';
import type { Executor } from '../auth/auth.repo.js';

/**
 * My notes (spec-v2 §6, plans/13-my-notes.md). Every query is scoped by the owner. Note text is
 * plain (decided 16 Dec) and is never put into logs, audit rows or push text.
 */

export type NoteRow = Selectable<Notes>;

/** A note with what the serializer shows: the linked live case and the voice file. */
export interface NoteView extends Omit<NoteRow, 'search'> {
  case_title: string | null;
  case_no: string | null;
  live_case_id: string | null;
  voice_mime: string | null;
  voice_size_bytes: string | number | null;
  voice_duration_sec: number | null;
}

const restorableSince = sql<Date>`now() - make_interval(days => ${RETENTION.deletedNotesDays})`;

const viewQuery = (db: Executor) =>
  db
    .selectFrom('notes as n')
    // A soft-deleted case is hidden (case: null); it shows again if the case is restored.
    .leftJoin('cases as c', (j) => j.onRef('c.id', '=', 'n.case_id').on('c.deleted_at', 'is', null))
    .leftJoin('files as f', 'f.id', 'n.voice_file_id')
    .select([
      'n.id',
      'n.owner_id',
      'n.title',
      'n.body',
      'n.tag',
      'n.case_id',
      'n.pinned',
      'n.checklist',
      'n.voice_file_id',
      'n.reminder_event_id',
      'n.reminder_at',
      'n.edited_at',
      'n.deleted_at',
      'n.created_at',
      'n.updated_at',
      'c.id as live_case_id',
      'c.title as case_title',
      'c.case_no',
      'f.mime as voice_mime',
      'f.size_bytes as voice_size_bytes',
      'f.duration_sec as voice_duration_sec',
    ]);

export async function insertNote(
  db: Executor,
  values: {
    owner_id: string;
    title: string;
    body: string;
    tag: string;
    case_id: string | null;
    pinned: boolean;
    checklist: string;
    edited_at: Date;
  },
): Promise<string> {
  const row = await db.insertInto('notes').values(values).returning('id').executeTakeFirstOrThrow();
  return row.id;
}

/**
 * The owner's note: `live` (not deleted) or `restorable` (deleted within the restore window).
 * Anything else (someone else's, missing, past the window) → undefined → 404.
 */
export async function findOwnNote(
  db: Executor,
  ownerId: string,
  id: string,
  options: { state?: 'live' | 'restorable'; forUpdate?: boolean } = {},
): Promise<Omit<NoteRow, 'search'> | undefined> {
  let q = db
    .selectFrom('notes')
    .select([
      'id',
      'owner_id',
      'title',
      'body',
      'tag',
      'case_id',
      'pinned',
      'checklist',
      'voice_file_id',
      'reminder_event_id',
      'reminder_at',
      'edited_at',
      'deleted_at',
      'created_at',
      'updated_at',
    ])
    .where('id', '=', id)
    .where('owner_id', '=', ownerId);
  q =
    options.state === 'restorable'
      ? q.where('deleted_at', 'is not', null).where('deleted_at', '>', restorableSince)
      : q.where('deleted_at', 'is', null);
  if (options.forUpdate) q = q.forUpdate();
  return q.executeTakeFirst();
}

/** The note as shown (live, or restorable for "Recently deleted"). */
export async function findNoteView(
  db: Executor,
  ownerId: string,
  id: string,
): Promise<NoteView | undefined> {
  return viewQuery(db)
    .where('n.id', '=', id)
    .where('n.owner_id', '=', ownerId)
    .executeTakeFirst() as Promise<NoteView | undefined>;
}

export type NoteUpdate = Partial<{
  title: string;
  body: string;
  tag: string;
  case_id: string | null;
  pinned: boolean;
  checklist: string;
  voice_file_id: string | null;
  reminder_event_id: string | null;
  reminder_at: Date | null;
  edited_at: Date;
  deleted_at: Date | null;
}>;

export async function updateNote(db: Executor, id: string, set: NoteUpdate): Promise<void> {
  if (Object.keys(set).length === 0) return;
  await db.updateTable('notes').set(set).where('id', '=', id).execute();
}

export interface NoteListFilters {
  ownerId: string;
  deleted: boolean;
  tag?: string;
  caseId?: string;
  pinned?: boolean;
  words?: string[];
  /** Live list: (pinned, edited_at, id) of the last item; deleted list: (deleted_at, id). */
  after?: { pinned: boolean; at: string; id: string } | { at: string; id: string };
  limit: number;
}

/**
 * Live list: pinned first, then most recently edited (also with `q`, no ranking).
 * "Recently deleted": newest delete first, within the restore window.
 */
export async function listNotes(db: Executor, f: NoteListFilters): Promise<NoteView[]> {
  let q = viewQuery(db).where('n.owner_id', '=', f.ownerId);
  q = f.deleted
    ? q.where('n.deleted_at', 'is not', null).where('n.deleted_at', '>', restorableSince)
    : q.where('n.deleted_at', 'is', null);
  if (f.tag) q = q.where('n.tag', '=', f.tag);
  // ?caseId= matches only while the case is live (a deleted case's link is hidden).
  if (f.caseId) q = q.where('n.case_id', '=', f.caseId).where('c.id', 'is not', null);
  if (f.pinned !== undefined) q = q.where('n.pinned', '=', f.pinned);
  if (f.words && f.words.length > 0) {
    q = q.where(sql<boolean>`n.search @@ ${prefixTsQuery(f.words)}`);
  }
  if (f.deleted) {
    if (f.after) {
      q = q.where(
        sql<boolean>`(n.deleted_at, n.id) < (${f.after.at}::timestamptz, ${f.after.id}::uuid)`,
      );
    }
    q = q.orderBy('n.deleted_at', 'desc').orderBy('n.id', 'desc');
  } else {
    if (f.after && 'pinned' in f.after) {
      q = q.where(
        sql<boolean>`(n.pinned, n.edited_at, n.id) < (${f.after.pinned}::boolean, ${f.after.at}::timestamptz, ${f.after.id}::uuid)`,
      );
    }
    q = q.orderBy('n.pinned', 'desc').orderBy('n.edited_at', 'desc').orderBy('n.id', 'desc');
  }
  return q.limit(f.limit + 1).execute() as Promise<NoteView[]>;
}

/** Another note (of anyone) already using this voice file. */
export async function voiceInUseElsewhere(
  db: Executor,
  fileId: string,
  noteId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom('notes')
    .select('id')
    .where('voice_file_id', '=', fileId)
    .where('id', '!=', noteId)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Diary hook (plans/13-my-notes.md §d): the diary event is the source of truth for the time. A
 * Diary edit copies the new start into the note; a Diary delete clears it (the FK clears the link).
 */
export async function syncNoteFromEvent(
  db: Executor,
  eventId: string,
  startsAt: Date | null,
): Promise<void> {
  await db
    .updateTable('notes')
    .set({ reminder_at: startsAt })
    .where('reminder_event_id', '=', eventId)
    .execute();
}

// --- Retention ----------------------------------------------------------------------------------

/** What purge.notes would delete: notes deleted longer ago than the restore window. */
export async function countNotesToPurge(db: Executor): Promise<number> {
  const row = await db
    .selectFrom('notes')
    .select(sql<string>`count(*)`.as('n'))
    .where('deleted_at', 'is not', null)
    .where('deleted_at', '<=', restorableSince)
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** Hard-deletes expired notes; returns their voice files (owner, id) for the caller to release. */
export async function purgeNotes(
  db: Executor,
): Promise<{ deleted: number; voiceFileIds: string[] }> {
  const rows = await db
    .deleteFrom('notes')
    .where('deleted_at', 'is not', null)
    .where('deleted_at', '<=', restorableSince)
    .returning(['id', 'voice_file_id'])
    .execute();
  return {
    deleted: rows.length,
    voiceFileIds: rows.map((r) => r.voice_file_id).filter((v): v is string => v !== null),
  };
}

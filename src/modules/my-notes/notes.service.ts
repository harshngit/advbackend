import { DIARY_DEFAULT_OFFSETS } from '../../config/reminders.js';
import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { searchWords } from '../../lib/search.js';
import type { Executor } from '../auth/auth.repo.js';
import { assertOwnLiveCase } from '../cases/case-access.js';
import * as diaryRepo from '../diary/diary.repo.js';
import { assertOwnFile, releaseFile } from '../files/files.service.js';
import { cancelReminders } from '../reminders/reminders.service.js';
import { syncEventReminders } from '../reminders/reminders.sync.js';
import * as repo from './notes.repo.js';
import {
  CONTENT_FIELDS,
  type ChecklistItem,
  type CreateNoteBody,
  type ListNotesQuery,
  type Note,
  type PatchNoteBody,
  type ReminderBody,
  type VoiceBody,
} from './notes.schemas.js';

/**
 * My notes (spec-v2 §6, plans/13-my-notes.md). Advocates only (verified or not); owner only:
 * someone else's note, a missing one or a deleted one → 404. Note text (title, body, checklist)
 * is never written to logs, audit rows, error messages or push text: only ids leave this module.
 */

const noteNotFound = () => AppError.notFound('Note not found.');

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export function toNote(row: repo.NoteView): Note {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    tag: row.tag as Note['tag'],
    case:
      row.live_case_id && row.case_title !== null
        ? { id: row.live_case_id, caseNo: row.case_no, title: row.case_title }
        : null,
    pinned: row.pinned,
    checklist: (row.checklist as ChecklistItem[] | null) ?? [],
    voice:
      row.voice_file_id && row.voice_mime
        ? {
            fileId: row.voice_file_id,
            durationSec: row.voice_duration_sec,
            sizeBytes: Number(row.voice_size_bytes),
            mime: row.voice_mime,
          }
        : null,
    // The reminder shows only while its diary event exists (a deleted note keeps the time for restore).
    reminderAt: row.reminder_event_id ? iso(row.reminder_at) : null,
    editedAt: iso(row.edited_at)!,
    createdAt: iso(row.created_at)!,
    deletedAt: iso(row.deleted_at),
  };
}

async function ownNote(
  executor: Executor,
  ownerId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
) {
  const row = await repo.findOwnNote(executor, ownerId, id, options);
  if (!row) throw noteNotFound();
  return row;
}

async function viewOf(executor: Executor, ownerId: string, id: string): Promise<Note> {
  const row = await repo.findNoteView(executor, ownerId, id);
  if (!row) throw noteNotFound();
  return toNote(row);
}

/** 409 NOTE_CONFLICT with the current note when `ifEditedAt` is stale (millisecond precision). */
async function assertNotStale(
  trx: Executor,
  ownerId: string,
  row: { id: string; edited_at: Date | string },
  ifEditedAt: string,
) {
  if (new Date(row.edited_at).getTime() !== new Date(ifEditedAt).getTime()) {
    throw AppError.conflict(
      'NOTE_CONFLICT',
      'This note was changed on another device. Check the latest version.',
      { note: await viewOf(trx, ownerId, row.id) },
    );
  }
}

/** Title of the note's diary reminder: the note title, or "Note" (the body is never copied). */
const reminderTitle = (title: string) => (title.trim() ? title.slice(0, 200) : 'Note');

/** Removes the note's diary event with its reminders. */
async function dropEvent(trx: Executor, eventId: string | null) {
  if (!eventId) return;
  await cancelReminders(trx, 'diary_event', eventId);
  await diaryRepo.deleteEvent(trx, eventId);
}

/** Creates or moves the note's diary reminder (note.reminder push, keyed to the diary event). */
async function upsertEvent(
  trx: Executor,
  ownerId: string,
  note: { id: string; title: string; reminder_event_id: string | null },
  at: Date,
): Promise<string> {
  let eventId = note.reminder_event_id;
  if (eventId) {
    await diaryRepo.updateEvent(trx, eventId, { title: reminderTitle(note.title), starts_at: at });
  } else {
    eventId = await diaryRepo.insertEvent(trx, {
      advocate_id: ownerId,
      kind: 'reminder',
      title: reminderTitle(note.title),
      starts_at: at,
      duration_min: null,
      place: null,
      note: null,
      case_id: null,
      remind_before_min: [...DIARY_DEFAULT_OFFSETS.reminder],
    });
  }
  await repo.updateNote(trx, note.id, { reminder_event_id: eventId, reminder_at: at });
  await syncEventReminders(trx, eventId);
  return eventId;
}

// --- Reads --------------------------------------------------------------------------------------

/** GET /v1/notes: pinned first, then most recently edited; `deleted=true` → "Recently deleted". */
export async function listNotes(ownerId: string, query: ListNotesQuery) {
  const deleted = query.deleted === true;
  let after: repo.NoteListFilters['after'];
  if (query.cursor) {
    const validAt = (v: string | null) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
    if (deleted) {
      const [at, id] = decodeCursor(query.cursor, [validAt, isUuidValue]);
      after = { at: at!, id: id! };
    } else {
      const [pinned, at, id] = decodeCursor(query.cursor, [
        (v) => v === 'true' || v === 'false',
        validAt,
        isUuidValue,
      ]);
      after = { pinned: pinned === 'true', at: at!, id: id! };
    }
  }
  const words = query.q ? searchWords(query.q) : [];
  if (query.q && words.length === 0) return { items: [], nextCursor: null };
  const rows = await repo.listNotes(db, {
    ownerId,
    deleted,
    tag: query.tag,
    caseId: query.caseId,
    pinned: query.pinned,
    words,
    after,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  let nextCursor: string | null = null;
  if (rows.length > query.limit && last) {
    nextCursor = deleted
      ? encodeCursor([iso(last.deleted_at), last.id])
      : encodeCursor([String(last.pinned), iso(last.edited_at), last.id]);
  }
  return { items: page.map(toNote), nextCursor };
}

/** GET /v1/notes/:id (live notes only). */
export async function getNote(ownerId: string, id: string): Promise<Note> {
  await ownNote(db, ownerId, id);
  return viewOf(db, ownerId, id);
}

// --- Writes -------------------------------------------------------------------------------------

/** POST /v1/notes. */
export async function createNote(ownerId: string, body: CreateNoteBody): Promise<Note> {
  const id = await db.transaction().execute(async (trx) => {
    if (body.caseId) await assertOwnLiveCase(trx, ownerId, body.caseId);
    return repo.insertNote(trx, {
      owner_id: ownerId,
      title: body.title ?? '',
      body: body.body ?? '',
      tag: body.tag ?? 'general',
      case_id: body.caseId ?? null,
      pinned: body.pinned ?? false,
      checklist: JSON.stringify(body.checklist ?? []),
      edited_at: new Date(),
    });
  });
  return viewOf(db, ownerId, id);
}

/**
 * PATCH /v1/notes/:id. Content fields need a current `ifEditedAt` (else 409 NOTE_CONFLICT) and
 * move `editedAt`; a pin toggle needs neither and leaves `editedAt` alone.
 */
export async function patchNote(ownerId: string, id: string, patch: PatchNoteBody): Promise<Note> {
  await db.transaction().execute(async (trx) => {
    const row = await ownNote(trx, ownerId, id, { forUpdate: true });
    const content = CONTENT_FIELDS.some((f) => patch[f] !== undefined);
    if (content) await assertNotStale(trx, ownerId, row, patch.ifEditedAt!);
    if (patch.caseId) await assertOwnLiveCase(trx, ownerId, patch.caseId);
    const set: repo.NoteUpdate = {
      ...(patch.title !== undefined && { title: patch.title ?? '' }),
      ...(patch.body !== undefined && { body: patch.body ?? '' }),
      ...(patch.tag !== undefined && { tag: patch.tag }),
      ...(patch.caseId !== undefined && { case_id: patch.caseId }),
      ...(patch.checklist !== undefined && { checklist: JSON.stringify(patch.checklist) }),
      ...(patch.pinned !== undefined && { pinned: patch.pinned }),
      ...(content && { edited_at: new Date() }),
    };
    const title = set.title ?? row.title;
    const body = set.body ?? row.body;
    const items = patch.checklist ?? (row.checklist as ChecklistItem[]);
    if (content && !title.trim() && !body.trim() && items.length === 0) {
      throw AppError.validation([
        {
          location: 'body',
          path: 'body',
          message: 'A note needs a title, some text or a checklist item.',
          code: 'custom',
        },
      ]);
    }
    await repo.updateNote(trx, id, set);
    // The diary reminder shows the note title.
    if (set.title !== undefined && row.reminder_event_id) {
      await diaryRepo.updateEvent(trx, row.reminder_event_id, { title: reminderTitle(title) });
    }
  });
  return viewOf(db, ownerId, id);
}

/**
 * POST /v1/notes/:id/reminder: one reminder per note, a diary reminder that pushes note.reminder
 * (generic text). `null` removes it. Not a content edit: no ifEditedAt, editedAt unchanged.
 */
export async function setReminder(ownerId: string, id: string, body: ReminderBody): Promise<Note> {
  await db.transaction().execute(async (trx) => {
    const row = await ownNote(trx, ownerId, id, { forUpdate: true });
    if (body.at === null) {
      await dropEvent(trx, row.reminder_event_id);
      await repo.updateNote(trx, id, { reminder_event_id: null, reminder_at: null });
      return;
    }
    await upsertEvent(trx, ownerId, row, body.at);
  });
  return viewOf(db, ownerId, id);
}

/**
 * PUT /v1/notes/:id/voice: one voice note (a finished `note_voice` upload of the caller), or null
 * to remove it. A content edit (ifEditedAt). The old file is soft-deleted and its quota returned.
 */
export async function setVoice(ownerId: string, id: string, body: VoiceBody): Promise<Note> {
  if (body.fileId) await assertOwnFile(ownerId, body.fileId, 'note_voice', 'fileId');
  await db.transaction().execute(async (trx) => {
    const row = await ownNote(trx, ownerId, id, { forUpdate: true });
    await assertNotStale(trx, ownerId, row, body.ifEditedAt);
    if (body.fileId === row.voice_file_id) return;
    if (body.fileId && (await repo.voiceInUseElsewhere(trx, body.fileId, id))) {
      throw AppError.conflict('FILE_IN_USE', 'This recording is already attached to another note.');
    }
    await repo.updateNote(trx, id, { voice_file_id: body.fileId, edited_at: new Date() });
    if (row.voice_file_id) await releaseFile(trx, row.voice_file_id);
  });
  return viewOf(db, ownerId, id);
}

/**
 * DELETE /v1/notes/:id: soft delete (restorable 30 days). The reminder's diary event is removed
 * (its push cancelled); the time stays on the note so a restore can bring a future one back.
 */
export async function deleteNote(ownerId: string, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await ownNote(trx, ownerId, id, { forUpdate: true });
    await dropEvent(trx, row.reminder_event_id);
    await repo.updateNote(trx, id, { reminder_event_id: null, deleted_at: new Date() });
  });
}

/**
 * POST /v1/notes/:id/restore: within 30 days of the delete (later → 404). A reminder still in the
 * future comes back; one whose time has passed does not (decided 16 Dec).
 */
export async function restoreNote(ownerId: string, id: string): Promise<Note> {
  await db.transaction().execute(async (trx) => {
    const row = await repo.findOwnNote(trx, ownerId, id, { state: 'restorable', forUpdate: true });
    if (!row) throw noteNotFound();
    await repo.updateNote(trx, id, { deleted_at: null });
    const at = row.reminder_at ? new Date(row.reminder_at) : null;
    if (at && at.getTime() > Date.now()) {
      await upsertEvent(trx, ownerId, { ...row, reminder_event_id: null }, at);
    } else if (at) {
      await repo.updateNote(trx, id, { reminder_at: null });
    }
  });
  return viewOf(db, ownerId, id);
}

// --- Retention ----------------------------------------------------------------------------------

/** purge.notes: notes deleted more than 30 days ago are erased; their voice files are released. */
export async function purgeExpiredNotes(): Promise<{ deleted: number; voiceFiles: number }> {
  return db.transaction().execute(async (trx) => {
    const { deleted, voiceFileIds } = await repo.purgeNotes(trx);
    for (const fileId of voiceFileIds) await releaseFile(trx, fileId);
    return { deleted, voiceFiles: voiceFileIds.length };
  });
}

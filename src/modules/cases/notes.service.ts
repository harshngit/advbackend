import { db } from '../../db/kysely.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import type { Executor } from '../auth/auth.repo.js';
import { findOwnLiveCase } from './case-access.js';
import { caseNotFound, iso } from './cases.errors.js';
import * as repo from './cases.repo.js';
import type { CaseNoteItem, CreateNoteBody, PageQuery, PatchNoteBody } from './cases.schemas.js';

/**
 * Case notes (spec-v1 §8.1). `body` is encrypted at rest with DATA_ENCRYPTION_KEY (spec-v1 §12
 * "column-level encryption for case notes"), so notes are not searchable. `internal` (default
 * true) notes never reach the client; `internal: false` notes are shown to the linked client of a
 * shared case (Module 15). Only the author may edit or delete a note.
 */
const DETAIL_NOTES = 5;

const noteNotFound = () => AppError.notFound('Note not found.');

function toNoteItem(row: repo.NoteRow): CaseNoteItem {
  return {
    id: row.id,
    body: decrypt(row.body),
    internal: row.internal,
    author: { id: row.author_id, fullName: row.author_name },
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

/** For GET /v1/cases/:id. */
export async function latestNotes(executor: Executor, caseId: string): Promise<CaseNoteItem[]> {
  const rows = await repo.listNotes(executor, { caseId, limit: DETAIL_NOTES });
  return rows.slice(0, DETAIL_NOTES).map(toNoteItem);
}

async function ownCaseOr404(executor: Executor, advocateId: string, caseId: string) {
  if (!(await findOwnLiveCase(executor, advocateId, caseId))) throw caseNotFound();
}

/** GET /v1/cases/:id/notes: newest first. */
export async function listNotes(
  advocateId: string,
  caseId: string,
  query: PageQuery,
): Promise<{ items: CaseNoteItem[]; nextCursor: string | null }> {
  await ownCaseOr404(db, advocateId, caseId);
  const afterId = query.cursor ? decodeCursor(query.cursor, [isUuidValue])[0]! : undefined;
  const rows = await repo.listNotes(db, { caseId, afterId, limit: query.limit });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toNoteItem),
    nextCursor: rows.length > query.limit && last ? encodeCursor([last.id]) : null,
  };
}

/** POST /v1/cases/:id/notes. */
export async function createNote(
  advocateId: string,
  caseId: string,
  input: CreateNoteBody,
): Promise<CaseNoteItem> {
  await ownCaseOr404(db, advocateId, caseId);
  const id = await repo.insertNote(db, {
    case_id: caseId,
    author_id: advocateId,
    body: encrypt(input.body),
    internal: input.internal ?? true,
  });
  return toNoteItem((await repo.findNote(db, caseId, id))!);
}

async function authoredNote(advocateId: string, caseId: string, noteId: string) {
  await ownCaseOr404(db, advocateId, caseId);
  const note = await repo.findNote(db, caseId, noteId);
  if (!note) throw noteNotFound();
  // Today the author is always the case's advocate; this matters once juniors get access (TODO).
  if (note.author_id !== advocateId) {
    throw AppError.forbidden('Only the author can change this note.');
  }
  return note;
}

/** PATCH /v1/cases/:id/notes/:nid (author only). */
export async function updateNote(
  advocateId: string,
  caseId: string,
  noteId: string,
  patch: PatchNoteBody,
): Promise<CaseNoteItem> {
  await authoredNote(advocateId, caseId, noteId);
  await repo.updateNote(db, noteId, {
    ...(patch.body !== undefined && { body: encrypt(patch.body) }),
    ...(patch.internal !== undefined && { internal: patch.internal }),
  });
  return toNoteItem((await repo.findNote(db, caseId, noteId))!);
}

/** DELETE /v1/cases/:id/notes/:nid (author only). Hard delete: the table has no deleted_at. */
export async function deleteNote(advocateId: string, caseId: string, noteId: string) {
  await authoredNote(advocateId, caseId, noteId);
  await repo.deleteNote(db, noteId);
}

import { db } from '../../db/kysely.js';
import { decodeCursor, encodeCursor, isUuidValue } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { insertAudit } from '../audit/audit.repo.js';
import type { Executor } from '../auth/auth.repo.js';
import { isUniqueViolation } from '../auth/auth.errors.js';
import { findOwnLiveCase } from '../cases/case-access.js';
import { caseNotFound, iso } from '../cases/cases.errors.js';
import * as filesRepo from '../files/files.repo.js';
import { assertOwnFile, usageFor } from '../files/files.service.js';
import { purposeRule } from '../files/purposes.js';
import * as repo from './documents.repo.js';
import {
  DOCUMENT_FOLDERS,
  type CreateDocumentBody,
  type DocumentAccess,
  type DocumentFolderCounts,
  type DocumentItem,
  type DocumentKind,
  type ListDocumentsQuery,
  type PatchDocumentBody,
} from './documents.schemas.js';

/**
 * Document vault (spec-v1 §8.4). The bytes are uploaded with the Module 2 flow (purpose
 * `document`, 25 MB, counted in the storage quota); a document gives the uploaded file a name,
 * folder, access level and optional case. Owner only (advocates); others → 404.
 */
export interface Caller {
  userId: string;
  ip: string | null;
}

const documentNotFound = () => AppError.notFound('Document not found.');

const fileInUse = () =>
  AppError.conflict('FILE_IN_USE', 'This file is already used somewhere else.');

const needsCase = () =>
  AppError.businessRule(
    'DOCUMENT_NEEDS_CASE',
    'Link the document to a case before sharing it with the client.',
  );

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export function kindFromMime(mime: string): DocumentKind {
  if (mime === 'application/pdf') return 'pdf';
  if (mime === DOCX) return 'docx';
  if (mime.startsWith('image/')) return 'img';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return 'other';
}

function toDocumentItem(row: repo.DocumentRow): DocumentItem {
  return {
    id: row.id,
    fileId: row.file_id,
    caseId: row.case_id,
    name: row.name,
    kind: row.kind as DocumentKind,
    folder: row.folder as DocumentItem['folder'],
    access: row.access as DocumentAccess,
    pages: row.pages,
    sizeBytes: Number(row.size_bytes),
    mime: row.mime,
    scanStatus: row.scan_status as DocumentItem['scanStatus'],
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

async function assertOwnCase(
  executor: Executor,
  userId: string,
  caseId: string | null | undefined,
) {
  if (caseId && !(await findOwnLiveCase(executor, userId, caseId))) throw caseNotFound();
}

async function auditAccessChange(
  trx: Executor,
  caller: Caller,
  documentId: string,
  before: string | null,
  after: string,
) {
  // Only changes that start or stop sharing with the client are sensitive (architecture §3.7).
  if (before === after || (before !== 'client' && after !== 'client')) return;
  await insertAudit(trx, {
    actorType: 'user',
    actorId: caller.userId,
    action: 'document.access_change',
    targetType: 'document',
    targetId: documentId,
    ip: caller.ip,
    meta: { before, after },
  });
}

/** GET /v1/documents: newest first + folder counts + storage ("214 MB of 5 GB used"). */
export async function listDocuments(caller: Caller, query: ListDocumentsQuery) {
  const afterId = query.cursor ? decodeCursor(query.cursor, [isUuidValue])[0]! : undefined;
  const filters = {
    ownerId: caller.userId,
    caseId: query.caseId,
    access: query.access,
  };
  const [rows, counts, usage] = await Promise.all([
    repo.listDocuments(db, { ...filters, folder: query.folder, afterId, limit: query.limit }),
    repo.folderCounts(db, filters),
    usageFor(caller.userId),
  ]);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  const folders = Object.fromEntries(
    DOCUMENT_FOLDERS.map((f) => [f, counts[f] ?? 0]),
  ) as DocumentFolderCounts;
  return {
    items: page.map(toDocumentItem),
    nextCursor: rows.length > query.limit && last ? encodeCursor([last.id]) : null,
    folders,
    storage: { usedBytes: usage.bytesUsed, quotaBytes: usage.quotaBytes },
  };
}

/** POST /v1/documents: attach an uploaded `document` file. */
export async function createDocument(
  caller: Caller,
  input: CreateDocumentBody,
): Promise<DocumentItem> {
  // Own file, purpose document, upload complete, not infected (404 / 400 / 409 / 403).
  await assertOwnFile(caller.userId, input.fileId, 'document', 'fileId');
  const access = input.access ?? 'private';
  if (access === 'client' && !input.caseId) throw needsCase();

  const id = await db.transaction().execute(async (trx) => {
    const file = await filesRepo.findLiveFile(trx, input.fileId, { forUpdate: true });
    if (!file || file.owner_id !== caller.userId) throw AppError.notFound('File not found.');
    if (await filesRepo.isAttached(trx, file.id)) throw fileInUse();
    await assertOwnCase(trx, caller.userId, input.caseId);
    let documentId: string;
    try {
      documentId = await repo.insertDocument(trx, {
        owner_id: caller.userId,
        file_id: file.id,
        case_id: input.caseId ?? null,
        name: input.name,
        kind: kindFromMime(file.mime),
        folder: input.folder ?? 'Pleadings',
        access,
        size_bytes: Number(file.size_bytes),
      });
    } catch (err) {
      if (isUniqueViolation(err, 'documents_file_id_key')) throw fileInUse();
      throw err;
    }
    await auditAccessChange(trx, caller, documentId, null, access);
    return documentId;
  });
  return getOwnDocument(db, caller.userId, id);
}

async function getOwnDocument(executor: Executor, userId: string, id: string) {
  const row = await repo.findOwnDocument(executor, userId, id);
  if (!row) throw documentNotFound();
  return toDocumentItem(row);
}

/** PATCH /v1/documents/:id: rename, move (folder / case), change access. */
export async function updateDocument(
  caller: Caller,
  id: string,
  patch: PatchDocumentBody,
): Promise<DocumentItem> {
  await db.transaction().execute(async (trx) => {
    const current = await repo.findOwnDocument(trx, caller.userId, id, { forUpdate: true });
    if (!current) throw documentNotFound();
    if (patch.caseId) await assertOwnCase(trx, caller.userId, patch.caseId);
    const access = patch.access ?? current.access;
    const caseId = patch.caseId !== undefined ? patch.caseId : current.case_id;
    if (access === 'client' && !caseId) throw needsCase();
    await repo.updateDocument(trx, id, {
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.folder !== undefined && { folder: patch.folder }),
      ...(patch.access !== undefined && { access: patch.access }),
      ...(patch.caseId !== undefined && { case_id: patch.caseId }),
    });
    await auditAccessChange(trx, caller, id, current.access, access);
  });
  return getOwnDocument(db, caller.userId, id);
}

/**
 * DELETE /v1/documents/:id: removes the document and its file in one transaction and gives the
 * storage back. The stored bytes are removed by the hourly file cleanup. No restore (spec-v1 has none).
 */
export async function deleteDocument(caller: Caller, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const current = await repo.findOwnDocument(trx, caller.userId, id, { forUpdate: true });
    if (!current) throw documentNotFound();
    const file = await filesRepo.findLiveFile(trx, current.file_id, { forUpdate: true });
    await repo.deleteDocument(trx, id);
    if (file && !(await filesRepo.isAttached(trx, file.id))) {
      await filesRepo.softDelete(trx, file.id);
      const rule = purposeRule(file.purpose as Parameters<typeof purposeRule>[0]);
      if (rule.countsTowardQuota && file.upload_status === 'uploaded') {
        await filesRepo.subtractUsage(trx, caller.userId, Number(file.size_bytes));
      }
    }
  });
}

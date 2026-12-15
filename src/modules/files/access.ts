import type { UserRole } from '../../lib/jwt.js';
import type { Executor } from '../auth/auth.repo.js';
import { clientCanReadDocumentFile } from '../cases/case-access.js';
import type { FileRow } from './files.repo.js';
import { PURPOSES, type PurposeRule } from './purposes.js';

/**
 * Who may download a file (GET /v1/files/:id/url), in one place (plans/00-architecture.md §3.3).
 * A caller may read a file when ANY rule says yes; otherwise the route answers 404.
 * Later modules add their rule here: note voice (13, owner only = covered), chat members (16),
 * post media (18).
 */
export interface FileReader {
  userId: string;
  role: UserRole;
}

type ReadRule = (db: Executor, reader: FileReader, file: FileRow) => Promise<boolean> | boolean;

const RULES: ReadRule[] = [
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

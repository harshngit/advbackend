import { sql } from 'kysely';
import type { Executor } from '../auth/auth.repo.js';
import { caseNotFound } from './cases.errors.js';
import { findOwnCase, type CaseRowWithNext } from './cases.repo.js';

/**
 * THE sharing policy for practice data (plans/00-architecture.md §3.3, spec-v1 §4 / §8.5).
 *
 * The advocate owns every record. A client sees a case only when they are its linked client
 * (`client_user_id`), `shared_with_client` is on and the case is not deleted; inside such a case
 * they see every hearing, notes with `internal = false`, fees only with `fees_shared_with_client`,
 * and documents with `access = 'client'`. Everything else → 404 for them.
 *
 * Module 15c: `client_user_id` is set ONLY when the advocate converts a lead from that client's
 * own consultation request (`auth.repo.linkInvitedCases` stays unused: never by phone). The
 * client routes (/v1/client/*) add "not blocked either way with the advocate"; so does the file
 * rule below.
 */

/** The advocate's own, non-deleted case (or undefined → the caller answers 404). */
export function findOwnLiveCase(
  db: Executor,
  advocateId: string,
  caseId: string,
  options: { forUpdate?: boolean } = {},
): Promise<CaseRowWithNext | undefined> {
  return findOwnCase(db, advocateId, caseId, { state: 'live', ...options });
}

/**
 * The one "own live case" check for modules that link to a case (diary, limitation, leads, notes):
 * another advocate's case, a deleted one or a missing one → 404 NOT_FOUND.
 */
export async function assertOwnLiveCase(
  db: Executor,
  advocateId: string,
  caseId: string,
): Promise<void> {
  if (!(await findOwnLiveCase(db, advocateId, caseId))) throw caseNotFound();
}

/** Cases a client may see (Module 15 builds its routes on this). */
export function clientCasesQuery(db: Executor, clientUserId: string) {
  return db
    .selectFrom('cases')
    .where('cases.client_user_id', '=', clientUserId)
    .where('cases.shared_with_client', '=', true)
    .where('cases.deleted_at', 'is', null);
}

/** Per-record rules inside a case the client may see. */
export const clientVisibility = {
  note: (note: { internal: boolean }) => !note.internal,
  fees: (c: { fees_shared_with_client: boolean }) => c.fees_shared_with_client,
  document: (d: { access: string }) => d.access === 'client',
};

/**
 * True when `clientUserId` may download this file because it belongs to a document marked
 * `client` on a live case shared with them. Used by the file-access resolver (files/access.ts).
 */
export async function clientCanReadDocumentFile(
  db: Executor,
  clientUserId: string,
  fileId: string,
): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`
    select exists (
      select 1
      from documents d
      join cases c on c.id = d.case_id
      where d.file_id = ${fileId}::uuid
        and d.deleted_at is null
        and d.access = 'client'
        and c.client_user_id = ${clientUserId}::uuid
        and c.shared_with_client
        and c.deleted_at is null
        and not exists (
          select 1 from blocks b
          where (b.blocker_id = ${clientUserId}::uuid and b.blocked_id = c.advocate_id)
             or (b.blocker_id = c.advocate_id and b.blocked_id = ${clientUserId}::uuid)
        )
    ) as ok
  `.execute(db);
  return rows[0]?.ok ?? false;
}

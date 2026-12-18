import { RETENTION } from '../../config/retention.js';
import { logger } from '../../lib/logger.js';
import { closeForLeavingClient } from '../open-requests/open-requests.refunds.js';
import { db } from '../../db/kysely.js';
import { getCourtItem } from '../courts/courts.service.js';
import { AppError } from '../../lib/errors.js';
import * as storage from '../../lib/storage.js';
import { insertAudit, listAudit } from '../audit/audit.repo.js';
import { qrUrlFor } from '../digital-id/digital-id.config.js';
import * as digitalIdRepo from '../digital-id/digital-id.repo.js';
import * as enrolment from '../enrolment/enrolment.service.js';
import type { AdminActor, RollCheck, SubmissionDetails } from '../enrolment/enrolment.service.js';
import * as enrolmentRepo from '../enrolment/enrolment.repo.js';
import * as filesRepo from '../files/files.repo.js';
import * as digitalIds from '../digital-id/digital-id.service.js';
import { afterRevokeAll, revokeAllSessions } from '../auth/session.service.js';
import { refreshAuthState } from '../auth/auth.cache.js';
import { notify } from '../notifications/notify.js';
import * as repo from './admin.repo.js';
import type {
  AuditLogsQuery,
  RejectBody,
  UsersQuery,
  VerificationListStatus,
  VerificationsQuery,
} from './admin.schemas.js';

/**
 * Admin review API (spec-v1 §6.4): the queue, one submission with its documents, the decisions,
 * suspend / reinstate, and the audit log. Every read of advocate data and every document link is
 * written to audit_logs ("every admin read of user data writes an audit_logs row", §4).
 */

/** Review SLA (spec-v1 §6.3: "ops notified; SLA 24 h"). */
export const REVIEW_SLA_SEC = 24 * 60 * 60;
/** Admin document links are short-lived: the link itself is the credential. */
export const ADMIN_FILE_LINK_TTL_SEC = 5 * 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/** Cursors carry the timestamp with microseconds (as Postgres stores it), so no row is skipped. */
function encodeCursor(row: { at: string; id: string }): string {
  return Buffer.from(JSON.stringify([row.at, row.id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { at: string; id: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      UUID.test(value[1]) &&
      !Number.isNaN(Date.parse(value[0]))
    ) {
      return { at: value[0], id: value[1] };
    }
  } catch {
    // fall through
  }
  throw AppError.validation([
    { location: 'query', path: 'cursor', message: 'Invalid cursor.', code: 'invalid_string' },
  ]);
}

const waiting = (submittedAt: Date | string | null) => {
  const waitingSec = submittedAt
    ? Math.max(0, Math.floor((Date.now() - new Date(submittedAt).getTime()) / 1000))
    : 0;
  return { waitingSec, overdue: waitingSec > REVIEW_SLA_SEC };
};

/** Open: time waiting so far. Decided: time it waited until the decision (never overdue). */
const waitingFor = (
  status: string,
  submittedAt: Date | string | null,
  reviewedAt: Date | string | null,
) => {
  if (status !== 'approved' && status !== 'rejected') return waiting(submittedAt);
  const waitingSec =
    submittedAt && reviewedAt
      ? Math.max(
          0,
          Math.floor((new Date(reviewedAt).getTime() - new Date(submittedAt).getTime()) / 1000),
        )
      : 0;
  return { waitingSec, overdue: false };
};

const reviewerOf = (id: string | null, name: string | null) => (id ? { id, name } : null);

// ---------------------------------------------------------------------------------------------
// Queue

export interface QueueItem {
  id: string;
  advocateId: string;
  status: 'submitted' | 'in_review' | 'approved' | 'rejected';
  name: string | null;
  rollName: string | null;
  stateBarCouncil: string | null;
  enrolmentNo: string | null;
  court: { name: string; district: string | null; state: string } | null;
  submittedAt: string;
  waitingSec: number;
  overdue: boolean;
  reviewer: { id: string; name: string | null } | null;
  claimedAt: string | null;
  /** When it was approved / rejected (null while open). */
  reviewedAt: string | null;
  rejectReason: string | null;
}

const LIST_MODES: Record<
  VerificationListStatus,
  { statuses: string[]; sort: 'queue' | 'decided' | 'newest' }
> = {
  open: { statuses: ['submitted', 'in_review'], sort: 'queue' },
  submitted: { statuses: ['submitted'], sort: 'queue' },
  in_review: { statuses: ['in_review'], sort: 'queue' },
  approved: { statuses: ['approved'], sort: 'decided' },
  rejected: { statuses: ['rejected'], sort: 'decided' },
  done: { statuses: ['approved', 'rejected'], sort: 'decided' },
  all: { statuses: ['submitted', 'in_review', 'approved', 'rejected'], sort: 'newest' },
};

/**
 * GET /v1/admin/verifications: the open queue oldest first (first in, first reviewed); decided
 * ones (approved / rejected / done) newest decision first; `all` newest submission first.
 */
export async function queue(query: VerificationsQuery) {
  const after = query.cursor ? decodeCursor(query.cursor) : undefined;
  const mode = LIST_MODES[query.status];
  const rows = await repo.listQueue(db, {
    statuses: mode.statuses,
    sort: mode.sort,
    council: query.council,
    state: query.state,
    district: query.district,
    after,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const items: QueueItem[] = page.map((r) => {
    const details = r.details as unknown as Partial<SubmissionDetails> | null;
    return {
      id: r.id,
      advocateId: r.advocate_id,
      status: r.status as QueueItem['status'],
      name: r.full_name,
      rollName: details?.rollName ?? null,
      stateBarCouncil: details?.stateBarCouncil ?? null,
      enrolmentNo: details?.enrolmentNo ?? null,
      court: r.court_name
        ? { name: r.court_name, district: r.court_district, state: r.court_state as string }
        : null,
      submittedAt: iso(r.submitted_at) as string,
      ...waitingFor(r.status, r.submitted_at, r.reviewed_at),
      reviewer: reviewerOf(r.reviewer_id, r.reviewer_name),
      claimedAt: r.status === 'in_review' ? iso(r.updated_at) : null,
      reviewedAt: iso(r.reviewed_at),
      rejectReason: r.status === 'rejected' ? r.reject_reason : null,
    };
  });
  const last = page.at(-1);
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeCursor({ at: last.cursor_at, id: last.id }) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// One submission + document links

const DOCUMENTS = {
  photo: 'photo_file_id',
  certificate: 'certificate_file_id',
  idFront: 'id_front_file_id',
  idBack: 'id_back_file_id',
} as const;
type DocumentKey = keyof typeof DOCUMENTS;

export interface DocumentLink {
  fileId: string;
  mime: string;
  sizeBytes: number;
  sha256: string | null;
  url: string;
  expiresAt: string;
}

async function signDocument(fileId: string | null): Promise<DocumentLink | null> {
  if (!fileId) return null;
  const file = await filesRepo.findLiveFile(db, fileId);
  if (!file || file.upload_status !== 'uploaded') return null;
  const signed = storage.downloadUrl(storage.toStoredFile(file), {
    ttlSec: ADMIN_FILE_LINK_TTL_SEC,
  });
  return {
    fileId: file.id,
    mime: file.mime,
    sizeBytes: Number(file.size_bytes),
    sha256: file.sha256,
    url: signed.url,
    expiresAt: signed.expiresAt.toISOString(),
  };
}

async function digitalIdView(advocateId: string) {
  const row = await digitalIdRepo.findLatest(db, advocateId);
  if (!row) return null;
  return {
    id: row.id,
    idNumber: row.id_number,
    status: row.revoked_at === null ? ('active' as const) : ('revoked' as const),
    issuedAt: iso(row.issued_at) as string,
    revokedAt: iso(row.revoked_at),
    qrUrl: qrUrlFor(row.qr_token),
    hasPublicPhoto: row.photo_file_id !== null,
  };
}

async function submissionOrThrow(submissionId: string) {
  const submission = await enrolmentRepo.findSubmissionById(db, submissionId);
  if (!submission || submission.status === 'draft') {
    throw AppError.notFound('Submission not found.');
  }
  return submission;
}

/** GET /v1/admin/verifications/:id. Audited: one view row + one row per document link. */
export async function getSubmission(submissionId: string, actor: AdminActor) {
  const submission = await submissionOrThrow(submissionId);
  const details = submission.details as unknown as SubmissionDetails | null;
  const purged = submission.documents_purged_at !== null;

  const documents = {} as Record<DocumentKey, DocumentLink | null>;
  for (const key of Object.keys(DOCUMENTS) as DocumentKey[]) {
    documents[key] = purged ? null : await signDocument(submission[DOCUMENTS[key]]);
  }

  const [account, history, court, digitalId, reviewer] = await Promise.all([
    repo.findAccount(db, submission.advocate_id),
    repo.listHistory(db, submission.advocate_id),
    details?.primaryCourtId ? getCourtItem(db, details.primaryCourtId) : undefined,
    digitalIdView(submission.advocate_id),
    submission.reviewer_id
      ? db
          .selectFrom('admin_users')
          .select('name')
          .where('id', '=', submission.reviewer_id)
          .executeTakeFirst()
      : undefined,
  ]);

  const base = { actorType: 'admin' as const, actorId: actor.adminId, ip: actor.ip };
  await insertAudit(
    db,
    {
      ...base,
      action: 'verification.view',
      targetType: 'verification_submission',
      targetId: submission.id,
      meta: { advocateId: submission.advocate_id },
    },
    ...(Object.entries(documents) as [DocumentKey, DocumentLink | null][])
      .filter(([, link]) => link !== null)
      .map(([key, link]) => ({
        ...base,
        action: 'verification.file_link',
        targetType: 'file',
        targetId: (link as DocumentLink).fileId,
        meta: { submissionId: submission.id, document: key },
      })),
  );

  return {
    id: submission.id,
    advocateId: submission.advocate_id,
    status: submission.status,
    submittedAt: iso(submission.submitted_at),
    ...(['submitted', 'in_review'].includes(submission.status)
      ? waiting(submission.submitted_at)
      : { waitingSec: null, overdue: false }),
    reviewer: reviewerOf(submission.reviewer_id, reviewer?.name ?? null),
    reviewedAt: iso(submission.reviewed_at),
    details,
    court: court ?? null,
    rollCheck: submission.roll_check ?? null,
    rejectReason: submission.reject_reason,
    fieldsToFix: submission.fields_to_fix,
    documents,
    documentsPurgedAt: iso(submission.documents_purged_at),
    account: account
      ? {
          id: account.id,
          fullName: account.full_name,
          email: account.email,
          phone: account.phone_e164,
          accountStatus: account.account_status,
          advocateStatus: account.advocate_status,
          createdAt: iso(account.created_at),
        }
      : null,
    history: history
      .filter((h) => h.id !== submission.id)
      .map((h) => ({
        id: h.id,
        status: h.status,
        submittedAt: iso(h.submitted_at),
        reviewedAt: iso(h.reviewed_at),
        rejectReason: h.reject_reason,
        fieldsToFix: h.fields_to_fix,
        reviewer: reviewerOf(h.reviewer_id, h.reviewer_name),
      })),
    digitalId,
  };
}

/** GET /v1/admin/verifications/:id/files/:fileId/url: a fresh 5-minute link (audited). */
export async function fileLink(submissionId: string, fileId: string, actor: AdminActor) {
  const submission = await submissionOrThrow(submissionId);
  const key = (Object.keys(DOCUMENTS) as DocumentKey[]).find(
    (k) => submission[DOCUMENTS[k]] === fileId,
  );
  if (!key || submission.documents_purged_at !== null) {
    throw AppError.notFound('File not found.');
  }
  const link = await signDocument(fileId);
  if (!link) throw AppError.notFound('File not found.');
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    ip: actor.ip,
    action: 'verification.file_link',
    targetType: 'file',
    targetId: fileId,
    meta: { submissionId, document: key },
  });
  return link;
}

// ---------------------------------------------------------------------------------------------
// Decisions (the state machine lives in the enrolment service)

/** The state after a decision: what the admin console shows next. */
export async function decisionResult(submissionId: string) {
  const submission = await submissionOrThrow(submissionId);
  const [account, digitalId] = await Promise.all([
    repo.findAccount(db, submission.advocate_id),
    digitalIdView(submission.advocate_id),
  ]);
  return {
    id: submission.id,
    advocateId: submission.advocate_id,
    status: submission.status,
    advocateStatus: account?.advocate_status ?? null,
    reviewerId: submission.reviewer_id,
    reviewedAt: iso(submission.reviewed_at),
    rejectReason: submission.reject_reason,
    fieldsToFix: submission.fields_to_fix,
    digitalId,
  };
}

export async function startReview(submissionId: string, actor: AdminActor, takeover?: boolean) {
  await submissionOrThrow(submissionId);
  await enrolment.startReview(submissionId, actor, { takeover });
  return decisionResult(submissionId);
}

export async function approve(submissionId: string, actor: AdminActor, rollCheck: RollCheck) {
  await submissionOrThrow(submissionId);
  await enrolment.approve(submissionId, actor, rollCheck);
  return decisionResult(submissionId);
}

export async function reject(submissionId: string, actor: AdminActor, body: RejectBody) {
  await submissionOrThrow(submissionId);
  await enrolment.reject(submissionId, actor, body);
  return decisionResult(submissionId);
}

// ---------------------------------------------------------------------------------------------
// Advocates

async function advocateView(advocateId: string) {
  const account = await repo.findAccount(db, advocateId);
  if (!account || account.role !== 'advocate' || account.advocate_status === null) {
    throw AppError.notFound('Advocate not found.');
  }
  const [digitalId, history] = await Promise.all([
    digitalIdView(advocateId),
    repo.listHistory(db, advocateId),
  ]);
  return {
    id: account.id,
    fullName: account.full_name,
    email: account.email,
    phone: account.phone_e164,
    accountStatus: account.account_status,
    advocateStatus: account.advocate_status,
    rollName: account.roll_name,
    enrolmentNo: account.enrolment_no,
    stateBarCouncil: account.state_bar_council,
    verifiedAt: iso(account.verified_at),
    suspendedAt: iso(account.suspended_at),
    createdAt: iso(account.created_at),
    digitalId,
    submissions: history.map((h) => ({
      id: h.id,
      status: h.status,
      submittedAt: iso(h.submitted_at),
      reviewedAt: iso(h.reviewed_at),
    })),
  };
}

/** GET /v1/admin/advocates/:id (audited). */
export async function getAdvocate(advocateId: string, actor: AdminActor) {
  const view = await advocateView(advocateId);
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    ip: actor.ip,
    action: 'advocate.view',
    targetType: 'advocate',
    targetId: advocateId,
  });
  return view;
}

export async function suspend(advocateId: string, actor: AdminActor, reason: string) {
  await advocateView(advocateId);
  await enrolment.suspend(advocateId, actor, reason);
  return advocateView(advocateId);
}

export async function reinstate(advocateId: string, actor: AdminActor) {
  await advocateView(advocateId);
  await enrolment.reinstate(advocateId, actor);
  return advocateView(advocateId);
}

// ---------------------------------------------------------------------------------------------
// App users (any admin role). Every read is audited (spec-v1 §4: admin reads of user data).

export interface AdminUserItem {
  id: string;
  role: 'client' | 'advocate';
  fullName: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  status: 'active' | 'suspended' | 'deleted';
  deletionRequestedAt: string | null;
  /** A QA test account (server script only); matched only with other test accounts. */
  isTestAccount: boolean;
  /** Set when an admin deleted the account; restorable until `restorableUntil`. */
  deletedAt: string | null;
  restorableUntil: string | null;
  advocate: {
    status: string;
    enrolmentNo: string | null;
    stateBarCouncil: string | null;
    verifiedAt: string | null;
    primaryCourt: { id: string; name: string } | null;
  } | null;
  lastSeenAt: string | null;
  createdAt: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const restoreDeadline = (deletedAt: Date | string) =>
  new Date(new Date(deletedAt).getTime() + RETENTION.deletedAccountsDays * DAY_MS);

type UserRow = Awaited<ReturnType<typeof repo.listUsers>>[number];

function toUserItem(r: UserRow): AdminUserItem {
  return {
    id: r.id,
    role: r.role as AdminUserItem['role'],
    fullName: r.full_name,
    email: r.email,
    phone: r.phone_e164,
    city: r.city,
    status: r.status as AdminUserItem['status'],
    deletionRequestedAt: iso(r.deletion_requested_at),
    isTestAccount: r.is_test_account,
    deletedAt: iso(r.deleted_at),
    restorableUntil: r.deleted_at ? iso(restoreDeadline(r.deleted_at)) : null,
    advocate:
      r.role === 'advocate'
        ? {
            status: r.advocate_status ?? 'not_started',
            enrolmentNo: r.enrolment_no,
            stateBarCouncil: r.state_bar_council,
            verifiedAt: iso(r.verified_at),
            primaryCourt: r.court_id ? { id: r.court_id, name: r.court_name as string } : null,
          }
        : null,
    lastSeenAt: iso(r.last_seen_at),
    createdAt: iso(r.created_at) as string,
  };
}

async function userItem(userId: string): Promise<AdminUserItem> {
  const [row] = await repo.listUsers(db, { id: userId, limit: 1 });
  if (!row) throw AppError.notFound('User not found.');
  return toUserItem(row);
}

/** GET /v1/admin/users: clients + advocates, newest first. */
export async function listUsers(query: UsersQuery, actor: AdminActor) {
  const after = query.cursor ? decodeCursor(query.cursor) : undefined;
  const rows = await repo.listUsers(db, { ...query, after });
  const page = rows.slice(0, query.limit);
  const items = page.map(toUserItem);
  const { cursor: _cursor, limit: _limit, ...filters } = query;
  await insertAudit(db, {
    actorType: 'admin',
    actorId: actor.adminId,
    ip: actor.ip,
    action: 'user.list',
    targetType: 'user',
    targetId: null,
    meta: { filters, count: items.length },
  });
  const last = page.at(-1);
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeCursor({ at: last.cursor_at, id: last.id }) : null,
  };
}

export type DeleteOutcome = 'deleted' | 'already_deleted' | 'not_found';

/**
 * Deletes one app user in its own transaction: status `deleted` (login and every token refused at
 * once, unlike a user's own request, which a new login cancels), all sessions end, an advocate's
 * Digital ID is revoked. The data is erased after RETENTION.deletedAccountsDays by the purge job
 * (src/jobs/purge-accounts.ts); until then an admin can restore the account. Audited (user.delete).
 */
async function deleteAccount(
  userId: string,
  actor: AdminActor,
  auditMeta: Record<string, unknown> = {},
): Promise<DeleteOutcome> {
  const result = await db.transaction().execute(async (trx) => {
    const user = await repo.lockUser(trx, userId);
    if (!user) return { outcome: 'not_found' as const, sessionIds: [] };
    if (user.status === 'deleted') return { outcome: 'already_deleted' as const, sessionIds: [] };

    await repo.setUserDeleted(trx, userId, true);
    const sessionIds = await revokeAllSessions(trx, userId, 'admin_delete');
    const id = user.role === 'advocate' ? await digitalIds.revoke(trx, userId) : null;
    await insertAudit(trx, {
      actorType: 'admin',
      actorId: actor.adminId,
      ip: actor.ip,
      action: 'user.delete',
      targetType: 'user',
      targetId: userId,
      meta: { role: user.role, before: { status: user.status }, ...auditMeta },
    });
    if (id) {
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: actor.adminId,
        ip: actor.ip,
        action: 'digital_id.revoke',
        targetType: 'digital_id',
        targetId: id.id,
        meta: { advocateId: userId, idNumber: id.id_number, cause: 'user.delete' },
      });
    }
    return { outcome: 'deleted' as const, sessionIds };
  });
  if (result.outcome === 'deleted') {
    await closeForLeavingClient(userId).catch((err: unknown) =>
      logger.error({ err, userId }, 'closing open requests failed'),
    );
    await afterRevokeAll(userId, result.sessionIds);
    // Email only (not built yet): logged.
    void notify('account.deleted', { data: { userId } });
  }
  return result.outcome;
}

/** DELETE /v1/admin/users/:id (any admin role). No reason needed. */
export async function deleteUser(userId: string, actor: AdminActor) {
  const outcome = await deleteAccount(userId, actor);
  if (outcome === 'not_found') throw AppError.notFound('User not found.');
  if (outcome === 'already_deleted') {
    throw AppError.conflict('USER_ALREADY_DELETED', 'This account is already deleted.');
  }
  return userItem(userId);
}

/**
 * POST /v1/admin/users/bulk-delete (any admin role): deletes each listed user independently, so
 * one unknown or already-deleted id doesn't stop the rest. Reports the outcome per id.
 */
export async function bulkDeleteUsers(userIds: string[], actor: AdminActor) {
  const results: { id: string; result: DeleteOutcome }[] = [];
  for (const id of userIds) {
    results.push({ id, result: await deleteAccount(id, actor, { bulk: true }) });
  }
  const deleted = results.filter((r) => r.result === 'deleted').length;
  return { deleted, skipped: results.length - deleted, results };
}

/**
 * POST /v1/admin/users/:id/restore (any admin role): undo an admin delete within
 * RETENTION.deletedAccountsDays. The user signs in again; a verified advocate's Digital ID works
 * again (a suspended advocate stays suspended). Audited.
 */
export async function restoreUser(userId: string, actor: AdminActor) {
  let cleanup: (() => Promise<void>) | null = null;
  try {
    await db.transaction().execute(async (trx) => {
      const user = await repo.lockUser(trx, userId);
      if (!user) throw AppError.notFound('User not found.');
      if (user.status !== 'deleted') {
        throw AppError.conflict('USER_NOT_DELETED', 'This account is not deleted.');
      }
      if (!user.deleted_at || restoreDeadline(user.deleted_at).getTime() <= Date.now()) {
        throw AppError.conflict(
          'RESTORE_WINDOW_PASSED',
          `Accounts can only be restored within ${RETENTION.deletedAccountsDays} days.`,
        );
      }
      await repo.setUserDeleted(trx, userId, false);
      let restored: Awaited<ReturnType<typeof digitalIds.restore>>['digitalId'] = null;
      if (user.role === 'advocate' && user.advocate_status === 'verified') {
        const approved = await enrolmentRepo.findLatestDecided(trx, userId);
        const source =
          approved?.status === 'approved' && approved.documents_purged_at === null
            ? approved.photo_file_id
            : null;
        const r = await digitalIds.restore(trx, userId, source);
        cleanup = r.cleanup;
        restored = r.digitalId;
      }
      await insertAudit(trx, {
        actorType: 'admin',
        actorId: actor.adminId,
        ip: actor.ip,
        action: 'user.restore',
        targetType: 'user',
        targetId: userId,
        meta: { role: user.role },
      });
      if (restored) {
        await insertAudit(trx, {
          actorType: 'admin',
          actorId: actor.adminId,
          ip: actor.ip,
          action: 'digital_id.restore',
          targetType: 'digital_id',
          targetId: restored.id,
          meta: { advocateId: userId, idNumber: restored.id_number, cause: 'user.restore' },
        });
      }
    });
  } catch (err) {
    if (cleanup) await (cleanup as () => Promise<void>)();
    throw err;
  }
  await refreshAuthState(userId);
  void notify('account.restored', { recipients: [userId], data: { userId } });
  return userItem(userId);
}

// ---------------------------------------------------------------------------------------------
// Audit log (super only; reading it is not itself logged)

export async function auditLogs(query: AuditLogsQuery) {
  const before = query.cursor ? decodeCursor(query.cursor) : undefined;
  const rows = await listAudit(db, {
    actorType: query.actorType,
    actorId: query.actorId,
    action: query.action,
    targetType: query.targetType,
    targetId: query.targetId,
    before: before ? { createdAt: before.at, id: before.id } : undefined,
    limit: query.limit,
  });
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({
      id: r.id,
      actorType: r.actor_type,
      actorId: r.actor_id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      ip: r.ip,
      meta: r.meta,
      createdAt: iso(r.created_at) as string,
    })),
    nextCursor:
      rows.length > query.limit && last ? encodeCursor({ at: last.cursor_at, id: last.id }) : null,
  };
}

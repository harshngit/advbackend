import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { AppError, type FieldError } from '../../lib/errors.js';
import type { AdvStatus } from '../../lib/jwt.js';
import { isUniqueViolation } from '../auth/auth.errors.js';
import { refreshAuthState } from '../auth/auth.cache.js';
import * as authRepo from '../auth/auth.repo.js';
import { grantStartingCredits } from '../credits/credits.service.js';
import * as digitalIds from '../digital-id/digital-id.service.js';
import * as filesRepo from '../files/files.repo.js';
import { assertOwnFile } from '../files/files.service.js';
import {
  councilName,
  ENROLMENT_NUMBER_PATTERN,
  enrolmentYearOf,
  normaliseEnrolmentNumber,
  type PracticeArea,
  type StateBarCouncilCode,
} from './enrolment.config.js';
import { verificationNotifier, type VerificationEvent } from './enrolment.notify.js';
import * as repo from './enrolment.repo.js';
import type { DetailsBody, IdCardBody } from './enrolment.schemas.js';

/**
 * Advocate enrolment (spec-v1 §6.3) and the verification state machine (§4, §6.4).
 *
 *   advocate_profiles.status   not_started → pending → verified ⇄ suspended
 *                                               ↘ rejected → (edit, resubmit) → pending
 *   verification_submissions   draft → submitted → in_review → approved | rejected
 *
 * Advocates fill 4 steps on a draft (each saved on its own), then submit. The admin transitions
 * (startReview, approve, reject, suspend, reinstate) are called by the admin API (/v1/admin).
 * Every transition: both statuses in one transaction, an audit_logs row, the cached sign-in state
 * refreshed (so the role/verification gate and GET /v1/me see it at once), and a notification hook.
 */

export type StepName = 'photo' | 'details' | 'certificate' | 'idCard';
const STEP_ORDER: StepName[] = ['photo', 'details', 'certificate', 'idCard'];

export interface SubmissionDetails {
  rollName: string;
  stateBarCouncil: StateBarCouncilCode;
  enrolmentNo: string;
  enrolmentYear: number | null;
  primaryCourtId: string;
  barAssociation: string;
  practiceAreas: PracticeArea[];
}

export interface VerificationView {
  status: AdvStatus;
  submissionStatus: 'draft' | 'submitted' | 'in_review' | 'approved' | 'rejected' | null;
  completedSteps: number;
  totalSteps: 4;
  steps: {
    photo: { complete: boolean; fileId: string | null };
    details: { complete: boolean } & {
      [K in keyof SubmissionDetails]: SubmissionDetails[K] | null;
    };
    certificate: { complete: boolean; fileId: string | null };
    idCard: { complete: boolean; frontFileId: string | null; backFileId: string | null };
  };
  submittedAt: string | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  fieldsToFix: string[];
  /** The last review decision (approved / rejected), even while a new draft is being edited. */
  lastDecision: { status: 'approved' | 'rejected'; reviewedAt: string } | null;
  timeline: { key: string; label: string; at: string | null }[];
}

// ---------------------------------------------------------------------------------------------
// Errors

const pendingError = () =>
  AppError.conflict(
    'VERIFICATION_PENDING',
    'Your enrolment is being reviewed. You can edit it again if the review asks for changes.',
  );
const verifiedError = () =>
  AppError.conflict('ALREADY_VERIFIED', 'Your enrolment is already verified.');
const lockedError = () =>
  AppError.conflict(
    'VERIFICATION_LOCKED',
    'Your advocate account is suspended. Contact support to change your enrolment.',
  );
const stateConflict = (message: string) =>
  AppError.conflict('VERIFICATION_STATE_CONFLICT', message);
const inUseError = () =>
  AppError.conflict(
    'ENROLMENT_NUMBER_IN_USE',
    'This enrolment number is already registered to another account. Contact support if it is yours.',
  );
const fieldError = (path: string, message: string): FieldError => ({
  location: 'body',
  path,
  message,
  code: 'custom',
});

function assertEditable(status: AdvStatus): void {
  if (status === 'pending') throw pendingError();
  if (status === 'verified') throw verifiedError();
  if (status === 'suspended') throw lockedError();
}

// ---------------------------------------------------------------------------------------------
// View

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

function detailsOf(row: repo.SubmissionRow | undefined): SubmissionDetails | null {
  return (row?.details as unknown as SubmissionDetails | null) ?? null;
}

function stepsDone(row: repo.SubmissionRow | undefined): Record<StepName, boolean> {
  return {
    photo: Boolean(row?.photo_file_id),
    details: detailsOf(row) !== null,
    certificate: Boolean(row?.certificate_file_id),
    idCard: Boolean(row?.id_front_file_id && row?.id_back_file_id),
  };
}

async function profileOrThrow(executor: authRepo.Executor, userId: string, forUpdate = false) {
  const profile = await repo.findProfile(executor, userId, { forUpdate });
  // Every advocate gets a profile row at sign-up; a missing one means "not an advocate".
  if (!profile) throw AppError.forbidden();
  return profile;
}

/** GET /v1/advocates/me/verification */
export async function getVerification(userId: string): Promise<VerificationView> {
  const profile = await profileOrThrow(db, userId);
  const row =
    (await repo.findOpenSubmission(db, userId)) ?? (await repo.findLatestSubmission(db, userId));
  const [createdAt, digitalIdAt, decided] = await Promise.all([
    repo.accountCreatedAt(db, userId),
    repo.digitalIdIssuedAt(db, userId),
    repo.findLatestDecided(db, userId),
  ]);
  // While the advocate fixes a rejected enrolment (a new draft), keep showing why it was rejected.
  const rejection =
    row?.status === 'rejected'
      ? row
      : row?.status === 'draft' && decided?.status === 'rejected'
        ? decided
        : undefined;
  const done = stepsDone(row);
  const details = detailsOf(row);
  const approved = row?.status === 'approved';

  return {
    status: profile.status as AdvStatus,
    submissionStatus: (row?.status as VerificationView['submissionStatus']) ?? null,
    completedSteps: STEP_ORDER.filter((s) => done[s]).length,
    totalSteps: 4,
    steps: {
      photo: { complete: done.photo, fileId: row?.photo_file_id ?? null },
      details: {
        complete: done.details,
        rollName: details?.rollName ?? null,
        stateBarCouncil: details?.stateBarCouncil ?? null,
        enrolmentNo: details?.enrolmentNo ?? null,
        enrolmentYear: details?.enrolmentYear ?? null,
        primaryCourtId: details?.primaryCourtId ?? null,
        barAssociation: details?.barAssociation ?? null,
        practiceAreas: details?.practiceAreas ?? null,
      },
      certificate: { complete: done.certificate, fileId: row?.certificate_file_id ?? null },
      idCard: {
        complete: done.idCard,
        frontFileId: row?.id_front_file_id ?? null,
        backFileId: row?.id_back_file_id ?? null,
      },
    },
    submittedAt: iso(row?.submitted_at),
    reviewedAt: iso(rejection ? rejection.reviewed_at : row?.reviewed_at),
    rejectReason: rejection?.reject_reason ?? null,
    fieldsToFix: rejection?.fields_to_fix ?? [],
    lastDecision: decided?.reviewed_at
      ? {
          status: decided.status as 'approved' | 'rejected',
          reviewedAt: new Date(decided.reviewed_at).toISOString(),
        }
      : null,
    // The app's timeline (spec-v1 §6.3; "Mobile verified" became "Account created": no phone OTP).
    timeline: [
      { key: 'account_created', label: 'Account created', at: iso(createdAt) },
      { key: 'documents_submitted', label: 'Documents submitted', at: iso(row?.submitted_at) },
      {
        key: 'roll_checked',
        label: 'Checked against the roll',
        at: approved ? iso(row?.reviewed_at) : null,
      },
      { key: 'digital_id_issued', label: 'Digital ID issued', at: iso(digitalIdAt) },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Steps

/** Checks a file for a step: the caller's own, purpose verification, uploaded, not infected. */
async function checkFile(userId: string, fileId: string, field: string, imageOnly = false) {
  const file = await assertOwnFile(userId, fileId, 'verification', field);
  if (imageOnly && !file.mime.startsWith('image/')) {
    throw AppError.validation([
      fieldError(field, 'The photo must be an image (JPEG, PNG or HEIC), not a PDF.'),
    ]);
  }
  return file;
}

/**
 * Saves one step on the advocate's draft (creating it, pre-filled from a rejected submission when
 * there is one). Files the step no longer uses are soft-deleted unless something else uses them.
 */
async function saveStep(
  userId: string,
  patch: Partial<
    Pick<
      repo.SubmissionRow,
      'photo_file_id' | 'certificate_file_id' | 'id_front_file_id' | 'id_back_file_id'
    >
  > & { details?: SubmissionDetails },
): Promise<VerificationView> {
  await db.transaction().execute(async (trx) => {
    const profile = await profileOrThrow(trx, userId, true);
    assertEditable(profile.status as AdvStatus);

    let draft = await repo.findOpenSubmission(trx, userId, { forUpdate: true });
    if (draft && draft.status !== 'draft') throw pendingError(); // status drift guard
    if (!draft) {
      const latest = await repo.findLatestSubmission(trx, userId);
      draft = await repo.insertDraft(
        trx,
        userId,
        latest?.status === 'rejected' ? latest : undefined,
      );
    }

    const replaced: string[] = [];
    for (const col of [
      'photo_file_id',
      'certificate_file_id',
      'id_front_file_id',
      'id_back_file_id',
    ] as const) {
      const next = patch[col];
      const prev = draft[col];
      if (next !== undefined && prev && prev !== next) replaced.push(prev);
    }

    const { details, ...files } = patch;
    await repo.updateSubmission(trx, draft.id, {
      ...files,
      ...(details ? { details: JSON.stringify(details) as unknown as Json } : {}),
    });

    for (const fileId of new Set(replaced)) {
      if (!(await filesRepo.isAttached(trx, fileId))) await filesRepo.softDelete(trx, fileId);
    }
  });
  return getVerification(userId);
}

export async function savePhoto(userId: string, fileId: string): Promise<VerificationView> {
  await checkFile(userId, fileId, 'fileId', true);
  // TODO(Module 4): face-present check is done by the reviewer (no face detection in the stack).
  return saveStep(userId, { photo_file_id: fileId });
}

export async function saveCertificate(userId: string, fileId: string): Promise<VerificationView> {
  await checkFile(userId, fileId, 'fileId');
  return saveStep(userId, { certificate_file_id: fileId });
}

export async function saveIdCard(userId: string, body: IdCardBody): Promise<VerificationView> {
  await checkFile(userId, body.frontFileId, 'frontFileId');
  await checkFile(userId, body.backFileId, 'backFileId');
  return saveStep(userId, { id_front_file_id: body.frontFileId, id_back_file_id: body.backFileId });
}

/** Normalises + checks the details; throws 422 / 400 / 409. */
async function checkDetails(
  executor: authRepo.Executor,
  userId: string,
  body: Omit<DetailsBody, 'enrolmentNo'> & { enrolmentNo: string },
): Promise<SubmissionDetails> {
  const enrolmentNo = normaliseEnrolmentNumber(body.enrolmentNo);
  if (!ENROLMENT_NUMBER_PATTERN.test(enrolmentNo)) {
    throw AppError.businessRule(
      'ENROLMENT_NUMBER_INVALID',
      'Enter the enrolment number as on your certificate, e.g. MAH/2318/2014.',
      {
        fields: [fieldError('enrolmentNo', 'Use the format CODE/NUMBER/YEAR, e.g. MAH/2318/2014.')],
      },
    );
  }
  if (!(await repo.findActiveCourt(executor, body.primaryCourtId))) {
    throw AppError.validation([fieldError('primaryCourtId', 'Pick a court from the list.')]);
  }
  if (await repo.enrolmentNumberHeldByOther(executor, userId, enrolmentNo)) throw inUseError();
  return {
    rollName: body.rollName,
    stateBarCouncil: body.stateBarCouncil,
    enrolmentNo,
    enrolmentYear: enrolmentYearOf(enrolmentNo),
    primaryCourtId: body.primaryCourtId,
    barAssociation: body.barAssociation,
    practiceAreas: body.practiceAreas,
  };
}

export async function saveDetails(userId: string, body: DetailsBody): Promise<VerificationView> {
  const profile = await profileOrThrow(db, userId);
  assertEditable(profile.status as AdvStatus); // before the format/duplicate checks
  const details = await checkDetails(db, userId, body);
  return saveStep(userId, { details });
}

// ---------------------------------------------------------------------------------------------
// Transitions

async function afterTransition(
  userId: string,
  event: VerificationEvent,
  meta: Record<string, unknown> = {},
) {
  await refreshAuthState(userId);
  verificationNotifier.notify(event, userId, meta);
}

/** POST /v1/advocates/me/verification/submit: draft → submitted, profile → pending. */
export async function submit(userId: string): Promise<VerificationView> {
  let submissionId = '';
  try {
    await db.transaction().execute(async (trx) => {
      const profile = await profileOrThrow(trx, userId, true);
      assertEditable(profile.status as AdvStatus);

      let draft = await repo.findOpenSubmission(trx, userId, { forUpdate: true });
      if (draft && draft.status !== 'draft') throw pendingError();
      if (!draft && profile.status === 'rejected') {
        const latest = await repo.findLatestSubmission(trx, userId);
        if (latest?.status === 'rejected') draft = await repo.insertDraft(trx, userId, latest);
      }
      const done = stepsDone(draft);
      const missing = STEP_ORDER.filter((s) => !done[s]);
      if (!draft || missing.length > 0) {
        throw AppError.businessRule(
          'VERIFICATION_INCOMPLETE',
          'Finish all 4 steps before submitting.',
          { missingSteps: missing },
        );
      }

      // Re-check everything: files may have changed state, the court may be gone, and another
      // account may have claimed the number since the details were saved.
      await checkFile(userId, draft.photo_file_id as string, 'photo', true);
      await checkFile(userId, draft.certificate_file_id as string, 'certificate');
      await checkFile(userId, draft.id_front_file_id as string, 'idCard.frontFileId');
      await checkFile(userId, draft.id_back_file_id as string, 'idCard.backFileId');
      const saved = detailsOf(draft) as SubmissionDetails;
      const details = await checkDetails(trx, userId, saved);

      await repo.updateSubmission(trx, draft.id, {
        status: 'submitted',
        submitted_at: new Date(),
        details: JSON.stringify(details) as unknown as Json,
        reviewer_id: null,
        reviewed_at: null,
        reject_reason: null,
        fields_to_fix: [],
      });
      await repo.updateProfile(trx, userId, {
        status: 'pending',
        roll_name: details.rollName,
        state_bar_council: councilName(details.stateBarCouncil) ?? details.stateBarCouncil,
        enrolment_no: details.enrolmentNo, // UNIQUE: the final guard against a race
        enrolment_year: details.enrolmentYear,
        bar_association: details.barAssociation,
        bar_association_id: await repo.findBarAssociationId(trx, details.barAssociation),
        primary_court_id: details.primaryCourtId,
        practice_areas: details.practiceAreas,
      });
      await repo.insertAudit(trx, {
        actorType: 'user',
        actorId: userId,
        action: 'verification.submit',
        targetType: 'verification_submission',
        targetId: draft.id,
      });
      submissionId = draft.id;
    });
  } catch (err) {
    if (isUniqueViolation(err, 'advocate_profiles_enrolment_no_key')) throw inUseError();
    throw err;
  }
  await afterTransition(userId, 'verification.submitted', { submissionId });
  return getVerification(userId);
}

/** Loads a submission + its profile (both locked) for an admin transition. */
async function lockForReview(trx: authRepo.Executor, submissionId: string) {
  const submission = await repo.findSubmissionById(trx, submissionId, { forUpdate: true });
  if (!submission) throw AppError.notFound('Submission not found.');
  const profile = await profileOrThrow(trx, submission.advocate_id, true);
  return { submission, profile };
}

/** Who is acting: the admin, their roles (claim rules) and IP (audit). */
export interface AdminActor {
  adminId: string;
  roles: readonly string[];
  ip: string | null;
}

/** A claim (in_review) older than this can be taken over by another verifier. */
export const REVIEW_CLAIM_STALE_MS = 2 * 60 * 60 * 1000;

const adminAudit = (actor: AdminActor) => ({
  actorType: 'admin' as const,
  actorId: actor.adminId,
  ip: actor.ip,
});

async function reviewerName(executor: authRepo.Executor, adminId: string | null) {
  if (!adminId) return null;
  const row = await executor
    .selectFrom('admin_users')
    .select(['id', 'name'])
    .where('id', '=', adminId)
    .executeTakeFirst();
  return row ?? null;
}

/**
 * Approve / reject on an in_review submission: only its reviewer or a super admin.
 * (A submitted one, not yet claimed, can be decided by any verifier.)
 */
async function assertMayDecide(
  trx: authRepo.Executor,
  submission: repo.SubmissionRow,
  actor: AdminActor,
) {
  if (
    submission.status === 'in_review' &&
    submission.reviewer_id !== actor.adminId &&
    !actor.roles.includes('super')
  ) {
    const reviewer = await reviewerName(trx, submission.reviewer_id);
    throw AppError.conflict(
      'REVIEW_CLAIMED',
      `${reviewer?.name ?? 'Another admin'} is reviewing this enrolment.`,
      { reviewer },
    );
  }
}

/**
 * A verifier opens a submitted enrolment (submitted → in_review; profile stays pending).
 * Calling it again on your own claim is a no-op. Someone else's claim → 409 with their name,
 * unless `takeover` and the claim is older than 2 h.
 */
export async function startReview(
  submissionId: string,
  actor: AdminActor,
  options: { takeover?: boolean } = {},
): Promise<void> {
  const result = await db.transaction().execute(async (trx) => {
    const { submission, profile } = await lockForReview(trx, submissionId);
    if (profile.status !== 'pending' || !['submitted', 'in_review'].includes(submission.status)) {
      throw stateConflict('Only a submitted enrolment can be taken into review.');
    }
    if (submission.status === 'in_review') {
      if (submission.reviewer_id === actor.adminId) return null; // already yours
      const reviewer = await reviewerName(trx, submission.reviewer_id);
      const stale = Date.now() - new Date(submission.updated_at).getTime() > REVIEW_CLAIM_STALE_MS;
      if (!options.takeover || !stale) {
        throw AppError.conflict(
          'VERIFICATION_STATE_CONFLICT',
          `${reviewer?.name ?? 'Another admin'} is already reviewing this enrolment.` +
            (stale ? ' Send takeover: true to take it over.' : ''),
          { reviewer, takeoverAllowed: stale },
        );
      }
    }
    await repo.updateSubmission(trx, submission.id, {
      status: 'in_review',
      reviewer_id: actor.adminId,
    });
    await repo.insertAudit(trx, {
      ...adminAudit(actor),
      action: 'verification.start_review',
      targetType: 'verification_submission',
      targetId: submission.id,
      meta: {
        before: { status: submission.status, reviewerId: submission.reviewer_id },
        after: { status: 'in_review', reviewerId: actor.adminId },
        ...(submission.status === 'in_review' ? { takeover: true } : {}),
      },
    });
    return submission.advocate_id;
  });
  if (result) await afterTransition(result, 'verification.in_review', { submissionId });
}

export interface RollCheck {
  source: string;
  matchedName: string;
  checkedAt: string;
}

/**
 * Approve (submitted | in_review → approved; profile pending → verified). In the same
 * transaction the Digital ID is issued (or the active one kept) with a public copy of the photo.
 */
export async function approve(
  submissionId: string,
  actor: AdminActor,
  rollCheck: RollCheck,
): Promise<void> {
  let cleanup: (() => Promise<void>) | null = null;
  let advocateId: string;
  try {
    advocateId = await db.transaction().execute(async (trx) => {
      const { submission, profile } = await lockForReview(trx, submissionId);
      if (!['submitted', 'in_review'].includes(submission.status) || profile.status !== 'pending') {
        throw stateConflict('Only a submitted enrolment can be approved.');
      }
      await assertMayDecide(trx, submission, actor);
      const details = detailsOf(submission) as SubmissionDetails;
      const now = new Date();
      await repo.updateSubmission(trx, submission.id, {
        status: 'approved',
        reviewer_id: actor.adminId,
        reviewed_at: now,
        roll_check: JSON.stringify(rollCheck) as unknown as Json,
      });
      await repo.updateProfile(trx, submission.advocate_id, {
        status: 'verified',
        verified_at: now,
      });
      // Module 15d: 5 starting credits, once per enrolment number.
      await grantStartingCredits(trx, submission.advocate_id, details.enrolmentNo);
      const issued = await digitalIds.issueOnApproval(trx, {
        advocateId: submission.advocate_id,
        councilCode: details.stateBarCouncil,
        photoFileId: submission.photo_file_id as string,
      });
      cleanup = issued.cleanup;
      await repo.insertAudit(
        trx,
        {
          ...adminAudit(actor),
          action: 'verification.approve',
          targetType: 'verification_submission',
          targetId: submission.id,
          meta: {
            before: { status: submission.status, advocateStatus: profile.status },
            after: { status: 'approved', advocateStatus: 'verified' },
            rollCheck,
          },
        },
        {
          ...adminAudit(actor),
          action: issued.issued ? 'digital_id.issue' : 'digital_id.photo_update',
          targetType: 'digital_id',
          targetId: issued.digitalId.id,
          meta: { advocateId: submission.advocate_id, idNumber: issued.digitalId.id_number },
        },
      );
      return submission.advocate_id;
    });
  } catch (err) {
    if (cleanup) await (cleanup as () => Promise<void>)();
    throw err;
  }
  await afterTransition(advocateId, 'verification.approved', { submissionId });
}

/**
 * Reject with a reason (→ rejected; profile pending → rejected). The enrolment number is
 * released (a rejected account doesn't hold it); the advocate can edit and resubmit.
 */
export async function reject(
  submissionId: string,
  actor: AdminActor,
  input: { reason: string; fieldsToFix?: string[] },
): Promise<void> {
  const advocateId = await db.transaction().execute(async (trx) => {
    const { submission, profile } = await lockForReview(trx, submissionId);
    if (!['submitted', 'in_review'].includes(submission.status) || profile.status !== 'pending') {
      throw stateConflict('Only a submitted enrolment can be rejected.');
    }
    await assertMayDecide(trx, submission, actor);
    const fieldsToFix = input.fieldsToFix ?? [];
    await repo.updateSubmission(trx, submission.id, {
      status: 'rejected',
      reviewer_id: actor.adminId,
      reviewed_at: new Date(),
      reject_reason: input.reason,
      fields_to_fix: fieldsToFix,
    });
    await repo.updateProfile(trx, submission.advocate_id, {
      status: 'rejected',
      enrolment_no: null,
    });
    await repo.insertAudit(trx, {
      ...adminAudit(actor),
      action: 'verification.reject',
      targetType: 'verification_submission',
      targetId: submission.id,
      meta: {
        before: { status: submission.status, advocateStatus: profile.status },
        after: { status: 'rejected', advocateStatus: 'rejected' },
        reason: input.reason,
        fieldsToFix,
      },
    });
    return submission.advocate_id;
  });
  await afterTransition(advocateId, 'verification.rejected', { submissionId });
}

/**
 * Suspend a verified advocate (verified → suspended). Bumps token_version (spec-v1 §6.4), so the
 * advocate's sessions end, and revokes the Digital ID (the public page shows "suspended").
 */
export async function suspend(
  advocateId: string,
  actor: AdminActor,
  reason: string,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const profile = await profileOrThrow(trx, advocateId, true);
    if (profile.status !== 'verified') {
      throw stateConflict('Only a verified advocate can be suspended.');
    }
    await repo.updateProfile(trx, advocateId, { status: 'suspended', suspended_at: new Date() });
    await authRepo.bumpTokenVersion(trx, advocateId);
    const revoked = await digitalIds.revoke(trx, advocateId);
    await repo.insertAudit(
      trx,
      {
        ...adminAudit(actor),
        action: 'advocate.suspend',
        targetType: 'advocate',
        targetId: advocateId,
        meta: { before: { status: 'verified' }, after: { status: 'suspended' }, reason },
      },
      ...(revoked
        ? [
            {
              ...adminAudit(actor),
              action: 'digital_id.revoke',
              targetType: 'digital_id',
              targetId: revoked.id,
              meta: { advocateId, idNumber: revoked.id_number },
            },
          ]
        : []),
    );
  });
  await afterTransition(advocateId, 'advocate.suspended');
}

/** Lift a suspension (suspended → verified). The same Digital ID works again. */
export async function reinstate(advocateId: string, actor: AdminActor): Promise<void> {
  let cleanup: (() => Promise<void>) | null = null;
  try {
    await db.transaction().execute(async (trx) => {
      const profile = await profileOrThrow(trx, advocateId, true);
      if (profile.status !== 'suspended') {
        throw stateConflict('Only a suspended advocate can be reinstated.');
      }
      await repo.updateProfile(trx, advocateId, { status: 'verified', suspended_at: null });
      const approved = await repo.findLatestDecided(trx, advocateId);
      const source =
        approved?.status === 'approved' && approved.documents_purged_at === null
          ? approved.photo_file_id
          : null;
      const restored = await digitalIds.restore(trx, advocateId, source);
      cleanup = restored.cleanup;
      await repo.insertAudit(
        trx,
        {
          ...adminAudit(actor),
          action: 'advocate.reinstate',
          targetType: 'advocate',
          targetId: advocateId,
          meta: { before: { status: 'suspended' }, after: { status: 'verified' } },
        },
        ...(restored.digitalId
          ? [
              {
                ...adminAudit(actor),
                action: 'digital_id.restore',
                targetType: 'digital_id',
                targetId: restored.digitalId.id,
                meta: { advocateId, idNumber: restored.digitalId.id_number },
              },
            ]
          : []),
      );
    });
  } catch (err) {
    if (cleanup) await (cleanup as () => Promise<void>)();
    throw err;
  }
  await afterTransition(advocateId, 'advocate.reinstated');
}

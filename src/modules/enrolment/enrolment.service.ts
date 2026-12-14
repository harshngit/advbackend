import { db } from '../../db/kysely.js';
import type { Json } from '../../db/types.js';
import { AppError, type FieldError } from '../../lib/errors.js';
import type { AdvStatus } from '../../lib/jwt.js';
import { isUniqueViolation } from '../auth/auth.errors.js';
import { refreshAuthState } from '../auth/auth.cache.js';
import * as authRepo from '../auth/auth.repo.js';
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
 * (startReview, approve, reject, suspend, reinstate) are ready for Module 4 but have no routes yet.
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
  const [createdAt, digitalIdAt] = await Promise.all([
    repo.accountCreatedAt(db, userId),
    repo.digitalIdIssuedAt(db, userId),
  ]);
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
    reviewedAt: iso(row?.reviewed_at),
    rejectReason: row?.status === 'rejected' ? row.reject_reason : null,
    fieldsToFix: row?.status === 'rejected' ? row.fields_to_fix : [],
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

/** Module 4: a verifier opens a submitted enrolment (submitted → in_review; profile stays pending). */
export async function startReview(submissionId: string, adminId: string): Promise<void> {
  const advocateId = await db.transaction().execute(async (trx) => {
    const { submission, profile } = await lockForReview(trx, submissionId);
    if (submission.status !== 'submitted' || profile.status !== 'pending') {
      throw stateConflict('Only a submitted enrolment can be taken into review.');
    }
    await repo.updateSubmission(trx, submission.id, { status: 'in_review', reviewer_id: adminId });
    await repo.updateProfile(trx, submission.advocate_id, { status: 'pending' });
    await repo.insertAudit(trx, {
      actorType: 'admin',
      actorId: adminId,
      action: 'verification.start_review',
      targetType: 'verification_submission',
      targetId: submission.id,
    });
    return submission.advocate_id;
  });
  await afterTransition(advocateId, 'verification.in_review', { submissionId });
}

export interface RollCheck {
  source: string;
  matchedName: string;
  checkedAt: string;
}

/**
 * Module 4: approve (submitted | in_review → approved; profile pending → verified).
 * TODO(Module 4): issue the Digital ID (digital_ids) in this transaction.
 */
export async function approve(
  submissionId: string,
  adminId: string,
  rollCheck: RollCheck,
): Promise<void> {
  const advocateId = await db.transaction().execute(async (trx) => {
    const { submission, profile } = await lockForReview(trx, submissionId);
    if (!['submitted', 'in_review'].includes(submission.status) || profile.status !== 'pending') {
      throw stateConflict('Only a submitted enrolment can be approved.');
    }
    const now = new Date();
    await repo.updateSubmission(trx, submission.id, {
      status: 'approved',
      reviewer_id: adminId,
      reviewed_at: now,
      roll_check: JSON.stringify(rollCheck) as unknown as Json,
    });
    await repo.updateProfile(trx, submission.advocate_id, { status: 'verified', verified_at: now });
    await repo.insertAudit(trx, {
      actorType: 'admin',
      actorId: adminId,
      action: 'verification.approve',
      targetType: 'verification_submission',
      targetId: submission.id,
      meta: { rollCheck },
    });
    return submission.advocate_id;
  });
  await afterTransition(advocateId, 'verification.approved', { submissionId });
}

/**
 * Module 4: reject with a reason (→ rejected; profile pending → rejected). The enrolment number is
 * released (a rejected account doesn't hold it); the advocate can edit and resubmit.
 */
export async function reject(
  submissionId: string,
  adminId: string,
  input: { reason: string; fieldsToFix?: string[] },
): Promise<void> {
  const advocateId = await db.transaction().execute(async (trx) => {
    const { submission, profile } = await lockForReview(trx, submissionId);
    if (!['submitted', 'in_review'].includes(submission.status) || profile.status !== 'pending') {
      throw stateConflict('Only a submitted enrolment can be rejected.');
    }
    await repo.updateSubmission(trx, submission.id, {
      status: 'rejected',
      reviewer_id: adminId,
      reviewed_at: new Date(),
      reject_reason: input.reason,
      fields_to_fix: input.fieldsToFix ?? [],
    });
    await repo.updateProfile(trx, submission.advocate_id, {
      status: 'rejected',
      enrolment_no: null,
    });
    await repo.insertAudit(trx, {
      actorType: 'admin',
      actorId: adminId,
      action: 'verification.reject',
      targetType: 'verification_submission',
      targetId: submission.id,
      meta: { reason: input.reason, fieldsToFix: input.fieldsToFix ?? [] },
    });
    return submission.advocate_id;
  });
  await afterTransition(advocateId, 'verification.rejected', { submissionId });
}

/**
 * Module 4: suspend a verified advocate (verified → suspended). Bumps token_version (spec-v1 §6.4),
 * so the advocate's sessions end. TODO(Module 4): revoke the Digital ID.
 */
export async function suspend(advocateId: string, adminId: string, reason: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const profile = await profileOrThrow(trx, advocateId, true);
    if (profile.status !== 'verified')
      throw stateConflict('Only a verified advocate can be suspended.');
    await repo.updateProfile(trx, advocateId, { status: 'suspended', suspended_at: new Date() });
    await authRepo.bumpTokenVersion(trx, advocateId);
    await repo.insertAudit(trx, {
      actorType: 'admin',
      actorId: adminId,
      action: 'advocate.suspend',
      targetType: 'advocate',
      targetId: advocateId,
      meta: { reason },
    });
  });
  await afterTransition(advocateId, 'advocate.suspended');
}

/** Module 4: lift a suspension (suspended → verified). TODO(Module 4): re-issue the Digital ID. */
export async function reinstate(advocateId: string, adminId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const profile = await profileOrThrow(trx, advocateId, true);
    if (profile.status !== 'suspended') {
      throw stateConflict('Only a suspended advocate can be reinstated.');
    }
    await repo.updateProfile(trx, advocateId, { status: 'verified', suspended_at: null });
    await repo.insertAudit(trx, {
      actorType: 'admin',
      actorId: adminId,
      action: 'advocate.reinstate',
      targetType: 'advocate',
      targetId: advocateId,
    });
  });
  await afterTransition(advocateId, 'advocate.reinstated');
}

/**
 * For Module 4: the review queue, oldest first (spec-v1 §6.4 "with SLA timer").
 */
export async function reviewQueue(limit = 50) {
  return db
    .selectFrom('verification_submissions')
    .select(['id', 'advocate_id', 'status', 'submitted_at'])
    .where('status', 'in', ['submitted', 'in_review'])
    .orderBy('submitted_at', 'asc')
    .orderBy('id', 'asc')
    .limit(limit)
    .execute();
}

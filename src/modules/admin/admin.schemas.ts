import { z } from 'zod';
import { COUNCIL_CODES } from '../enrolment/enrolment.config.js';

const cursor = z.string().max(400).optional();
const limit = z.coerce.number().int().min(1).max(100).default(20);

/**
 * GET /v1/admin/verifications. `status`:
 *   open (default) = submitted + in_review, oldest first (the queue);
 *   submitted | in_review: one of them, oldest first;
 *   approved | rejected | done (= both): newest decision first;
 *   all: every submitted enrolment, newest submission first.
 */
export const VERIFICATION_LIST_STATUSES = [
  'open',
  'submitted',
  'in_review',
  'approved',
  'rejected',
  'done',
  'all',
] as const;
export type VerificationListStatus = (typeof VERIFICATION_LIST_STATUSES)[number];

export const verificationsQuery = z
  .object({
    status: z.enum(VERIFICATION_LIST_STATUSES).default('open'),
    council: z.enum(COUNCIL_CODES).optional(),
    state: z.string().trim().min(1).max(100).optional(),
    district: z.string().trim().min(1).max(100).optional(),
    cursor,
    limit,
  })
  .strict();
export type VerificationsQuery = z.infer<typeof verificationsQuery>;

export const idParams = z.object({ id: z.string().uuid() }).strict();
export const fileLinkParams = z
  .object({ id: z.string().uuid(), fileId: z.string().uuid() })
  .strict();

export const startReviewBody = z.object({ takeover: z.boolean().optional() }).strict();

export const approveBody = z
  .object({
    rollCheck: z
      .object({
        source: z.string().trim().min(2).max(100),
        matchedName: z.string().trim().min(2).max(200),
        checkedAt: z.string().datetime({ offset: true }),
      })
      .strict(),
  })
  .strict();
export type ApproveBody = z.infer<typeof approveBody>;

export const FIX_FIELDS = ['photo', 'details', 'certificate', 'idCard'] as const;

export const rejectBody = z
  .object({
    reason: z.string().trim().min(10).max(500),
    fieldsToFix: z
      .array(z.enum(FIX_FIELDS))
      .max(4)
      .refine((f) => new Set(f).size === f.length, 'Fields must not repeat.')
      .default([]),
  })
  .strict();
export type RejectBody = z.infer<typeof rejectBody>;

export const suspendBody = z.object({ reason: z.string().trim().min(10).max(500) }).strict();

/** GET /v1/admin/users: app users (clients + advocates), newest first. */
export const ADVOCATE_STATUSES = [
  'not_started',
  'pending',
  'verified',
  'rejected',
  'suspended',
] as const;

const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');

export const usersQuery = z
  .object({
    role: z.enum(['client', 'advocate']).optional(),
    status: z.enum(['active', 'suspended', 'deleted']).optional(),
    advocateStatus: z.enum(ADVOCATE_STATUSES).optional(),
    deletionRequested: boolQuery.optional(),
    /** true: only test accounts (made by the server script); false: only real ones. */
    testAccount: boolQuery.optional(),
    q: z.string().trim().min(1).max(100).optional(),
    cursor,
    limit,
  })
  .strict();
export type UsersQuery = z.infer<typeof usersQuery>;

export const BULK_DELETE_MAX = 100;

/** POST /v1/admin/users/bulk-delete: up to 100 user ids, each once. */
export const bulkDeleteUsersBody = z
  .object({
    ids: z
      .array(z.string().uuid())
      .min(1, 'Select at least one user.')
      .max(BULK_DELETE_MAX, `Delete at most ${BULK_DELETE_MAX} users at a time.`)
      .refine((ids) => new Set(ids).size === ids.length, 'Each user id must appear once.'),
  })
  .strict();
export type BulkDeleteUsersBody = z.infer<typeof bulkDeleteUsersBody>;

export const auditLogsQuery = z
  .object({
    actorType: z.enum(['user', 'admin', 'system']).optional(),
    actorId: z.string().uuid().optional(),
    action: z.string().trim().min(1).max(100).optional(),
    targetType: z.string().trim().min(1).max(100).optional(),
    targetId: z.string().uuid().optional(),
    cursor,
    limit,
  })
  .strict();
export type AuditLogsQuery = z.infer<typeof auditLogsQuery>;

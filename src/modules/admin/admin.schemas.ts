import { z } from 'zod';
import { COUNCIL_CODES } from '../enrolment/enrolment.config.js';

const cursor = z.string().max(400).optional();
const limit = z.coerce.number().int().min(1).max(100).default(20);

/** GET /v1/admin/verifications. Default status: both submitted and in_review. */
export const verificationsQuery = z
  .object({
    status: z.enum(['submitted', 'in_review']).optional(),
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

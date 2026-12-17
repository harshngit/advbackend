import { z } from 'zod';
import { createCourtBody } from './courts.admin.schemas.js';
import { courtItem } from './courts.schemas.js';

/** "Court not listed" requests (plans/05-courts.md): asked in the app, decided in the admin console. */
export const COURT_REQUEST_STATUSES = ['pending', 'approved', 'merged', 'rejected'] as const;

/** At most this many new requests per user in 24 hours. */
export const COURT_REQUESTS_PER_DAY = 10;

const text = (min: number, max: number) =>
  z
    .string()
    .trim()
    .transform((v) => v.replace(/\s+/g, ' '))
    .pipe(z.string().min(min).max(max));

/** POST /v1/court-requests. */
export const createCourtRequestBody = z
  .object({
    name: text(3, 200),
    state: text(1, 100),
    district: text(1, 100).nullable().optional(),
    city: text(1, 100).nullable().optional(),
    note: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();
export type CreateCourtRequestBody = z.infer<typeof createCourtRequestBody>;

export const myCourtRequestsQuery = z
  .object({
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export type MyCourtRequestsQuery = z.infer<typeof myCourtRequestsQuery>;

export const adminCourtRequestsQuery = z
  .object({
    status: z.enum([...COURT_REQUEST_STATUSES, 'all']).default('pending'),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AdminCourtRequestsQuery = z.infer<typeof adminCourtRequestsQuery>;

export const courtRequestIdParams = z.object({ id: z.string().uuid() }).strict();

/** Approve: a new court from the request. kind is required; anything else overrides the request. */
export const approveCourtRequestBody = z
  .object(createCourtBody.shape)
  .omit({ isActive: true, ecourtsCode: true })
  .partial()
  .required({ kind: true })
  .strict();
export type ApproveCourtRequestBody = z.infer<typeof approveCourtRequestBody>;

/** Merge: the court was already listed. */
export const mergeCourtRequestBody = z.object({ courtId: z.string().uuid() }).strict();
export type MergeCourtRequestBody = z.infer<typeof mergeCourtRequestBody>;

export const rejectCourtRequestBody = z.object({ reason: text(3, 300) }).strict();
export type RejectCourtRequestBody = z.infer<typeof rejectCourtRequestBody>;

export const courtRequestItem = z.object({
  id: z.string().uuid(),
  name: z.string(),
  state: z.string(),
  district: z.string().nullable(),
  city: z.string().nullable(),
  note: z.string().nullable(),
  status: z.enum(COURT_REQUEST_STATUSES),
  court: courtItem
    .nullable()
    .describe('approved / merged: the court to pick. null while pending or when rejected.'),
  rejectReason: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type CourtRequestItem = z.infer<typeof courtRequestItem>;

export const adminCourtRequestItem = courtRequestItem.extend({
  requestedBy: z.object({
    id: z.string().uuid(),
    name: z.string().nullable(),
    role: z.enum(['client', 'advocate']),
  }),
  decidedBy: z.string().uuid().nullable(),
});
export type AdminCourtRequestItem = z.infer<typeof adminCourtRequestItem>;

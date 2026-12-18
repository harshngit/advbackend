import { z } from 'zod';
import { PROXY } from '../../config/proxy.js';
import { exactObject } from '../../lib/exactObject.js';
import { optionalLine, plainTextField, requiredLine } from '../../lib/plainText.js';

/** Module 18a: proxy counsel (plans/18-feed-proxy.md). */
export const PROXY_KINDS = ['pass_over', 'appearance', 'mention'] as const;
export const PROXY_STATUSES = [
  'open',
  'accepted',
  'completed',
  'cancelled',
  'expired',
  'no_show',
] as const;
export const CASE_TYPES = [
  'civil',
  'criminal',
  'family',
  'property',
  'consumer',
  'labour',
  'other',
] as const;
export const PROXY_REPORT_REASONS = ['spam', 'fake', 'solicitation', 'abuse', 'other'] as const;

const matter = requiredLine(PROXY.matterMax, 'Matter').refine(
  (v) => !/https?:\/\/|www\./i.test(v),
  {
    message: 'No links in the matter label.',
  },
);
const fee = z.number().int().positive().max(100_000_000).nullable();

export const createProxyBody = exactObject({
  /** Required unless hearingId is given (then the case's court is used). */
  courtId: z.string().uuid().optional(),
  /** One of my hearings: prefills court, date, stage, item number, courtroom, case details. */
  hearingId: z.string().uuid().optional(),
  /** Required unless hearingId is given (then the hearing date at 11:00 India time). */
  neededAt: z.string().datetime().optional(),
  kind: z.enum(PROXY_KINDS),
  matter,
  stage: optionalLine(80, 'Stage').optional(),
  caseType: z.enum(CASE_TYPES).nullable().optional(),
  courtroom: optionalLine(40, 'Courtroom').optional(),
  itemNo: z.number().int().min(1).max(100_000).nullable().optional(),
  instructions: plainTextField(PROXY.instructionsMax, 'Instructions').optional(),
  /** Offered fee in paise; null = mutual favour. Display only (settled outside the app). */
  feePaise: fee.optional(),
  /** From a hearing: share the case number and title with the responder after accepting. */
  shareCaseDetails: z.boolean().default(true),
});
export type CreateProxyBody = z.infer<typeof createProxyBody>;

export const patchProxyBody = exactObject(
  {
    neededAt: z.string().datetime().optional(),
    matter: matter.optional(),
    stage: optionalLine(80, 'Stage').optional(),
    courtroom: optionalLine(40, 'Courtroom').optional(),
    itemNo: z.number().int().min(1).max(100_000).nullable().optional(),
    instructions: plainTextField(PROXY.instructionsMax, 'Instructions').optional(),
    feePaise: fee.optional(),
  },
  { atLeastOne: true },
);
export type PatchProxyBody = z.infer<typeof patchProxyBody>;

export const listProxyQuery = z
  .object({
    scope: z.enum(['near', 'mine']).default('near'),
    /** scope=mine: requested (by me) or accepted (by me); default both. */
    role: z.enum(['requested', 'accepted']).optional(),
    status: z.enum(PROXY_STATUSES).optional(),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type ListProxyQuery = z.infer<typeof listProxyQuery>;

export const proxyParams = z.object({ id: z.string().uuid() });
export const reportProxyBody = exactObject({
  reason: z.enum(PROXY_REPORT_REASONS),
  note: plainTextField(500, 'Note').optional(),
});
export type ReportProxyBody = z.infer<typeof reportProxyBody>;

const person = z.object({
  id: z.string().uuid().nullable().describe('null: a deleted account ("Deleted user").'),
  name: z.string().nullable(),
  photoUrl: z.string().nullable(),
  enrolmentYear: z.number().int().nullable(),
  primaryCourt: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
});

export const proxySchema = z.object({
  id: z.string().uuid(),
  status: z.enum(PROXY_STATUSES),
  kind: z.enum(PROXY_KINDS),
  neededAt: z.string().datetime(),
  court: z.object({
    id: z.string().uuid(),
    name: z.string(),
    kind: z.string(),
    district: z.string().nullable(),
  }),
  distanceKm: z
    .number()
    .int()
    .nullable()
    .describe('Whole km from my point to the court (near list); null if unknown.'),
  stage: z.string().nullable(),
  caseType: z.enum(CASE_TYPES).nullable(),
  matter: z.string(),
  feePaise: z.number().int().nullable().describe('null = mutual favour. Display only.'),
  requester: person,
  /** Who accepted (requester and responder only; null before). */
  responder: person.nullable(),
  myRole: z.enum(['requester', 'responder', 'viewer']),
  /** Requester and responder only, after accepting (requester: always). Otherwise null. */
  details: z
    .object({
      caseNo: z.string().nullable(),
      caseTitle: z.string().nullable(),
      courtroom: z.string().nullable(),
      itemNo: z.number().int().nullable(),
      instructions: z.string().nullable(),
      hearingId: z.string().uuid().nullable().describe('Requester only.'),
      chatThreadId: z.string().uuid().nullable(),
    })
    .nullable(),
  acceptedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});
export type ProxyItem = z.infer<typeof proxySchema>;

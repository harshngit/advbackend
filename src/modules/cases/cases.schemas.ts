import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { indianMobile } from '../../lib/phone.js';
import { optionalLine, plainTextField, requiredLine, requiredText } from '../../lib/plainText.js';
import { courtItemLive, isoDate } from '../courts/courts.schemas.js';

/** cases.case_type CHECK values (001_schema.sql). */
export const CASE_TYPES = [
  'civil',
  'criminal',
  'family',
  'property',
  'consumer',
  'labour',
  'other',
] as const;
export type CaseType = (typeof CASE_TYPES)[number];

export const CASE_STATUSES = ['active', 'disposed', 'all', 'deleted'] as const;
export const CASE_SORTS = ['-createdAt', 'nextHearing'] as const;
export const HEARING_STATUSES = ['upcoming', 'today', 'overdue', 'none'] as const;

/** spec-v1 §2 "Max limit 100". */
const limit = z.coerce.number().int().min(1).max(100).default(20);
const cursor = z.string().max(400).optional();

/** CNR: 16 letters/digits; spaces and dashes are removed and letters upper-cased. */
export const cnrField = z
  .string()
  .max(40)
  .transform((v) => v.replace(/[\s-]/g, '').toUpperCase())
  .pipe(
    z.string().regex(/^[A-Z0-9]{16}$/, 'A CNR is 16 letters and digits, e.g. MHPU010011872025.'),
  );

const clientInput = exactObject({
  name: requiredLine(120, 'Client name'),
  phone: indianMobile.nullable().optional(),
});

/** Every case field the advocate can set (create and PATCH). */
const caseFields = {
  title: requiredLine(200, 'Title'),
  type: z.enum(CASE_TYPES),
  caseNo: optionalLine(100, 'Case number').optional(),
  cnr: cnrField.nullable().optional(),
  courtId: z.string().uuid().nullable().optional(),
  courtroom: optionalLine(50, 'Courtroom').optional(),
  judge: optionalLine(120, 'Judge').optional(),
  act: optionalLine(200, 'Act').optional(),
  stage: optionalLine(100, 'Stage').optional(),
  opponent: optionalLine(200, 'Opponent').optional(),
  filedOn: isoDate.nullable().optional(),
  nextHearingOn: isoDate.nullable().optional(),
  client: clientInput.nullable().optional(),
  inviteClient: z.boolean().optional(),
  sharedWithClient: z.boolean().optional(),
  feesSharedWithClient: z.boolean().optional(),
};

/** POST /v1/cases. Required: title + type (decided 15 Dec; plans/06-cases.md Q2). */
export const createCaseBody = exactObject(caseFields).superRefine((v, ctx) => {
  if (v.inviteClient && !v.client?.phone) {
    ctx.addIssue({
      code: 'custom',
      path: ['client', 'phone'],
      message: "Add the client's mobile number to invite them.",
    });
  }
});
export type CreateCaseBody = z.infer<typeof createCaseBody>;

/** PATCH /v1/cases/:id: any create field (none required) + disposed. */
export const patchCaseBody = exactObject(
  {
    ...caseFields,
    title: caseFields.title.optional(),
    type: caseFields.type.optional(),
    disposed: z.boolean().optional(),
  },
  { atLeastOne: true },
);
export type PatchCaseBody = z.infer<typeof patchCaseBody>;

export const listCasesQuery = z
  .object({
    status: z.enum(CASE_STATUSES).default('active'),
    q: z.string().trim().max(100).optional(),
    courtId: z.string().uuid().optional(),
    type: z.enum(CASE_TYPES).optional(),
    sort: z.enum(CASE_SORTS).default('-createdAt'),
    cursor,
    limit,
  })
  .strict();
export type ListCasesQuery = z.infer<typeof listCasesQuery>;

export const caseParams = z.object({ id: z.string().uuid() }).strict();
export const hearingParams = z.object({ id: z.string().uuid(), hid: z.string().uuid() }).strict();
export const noteParams = z.object({ id: z.string().uuid(), nid: z.string().uuid() }).strict();
export const feeParams = z.object({ id: z.string().uuid(), fid: z.string().uuid() }).strict();

// --- Hearings ---------------------------------------------------------------------------------
const hearingFields = {
  date: isoDate,
  purpose: optionalLine(200, 'Purpose').optional(),
  courtroom: optionalLine(50, 'Courtroom').optional(),
  itemNo: z.number().int().min(1).max(100_000).nullable().optional(),
};
export const createHearingBody = exactObject(hearingFields);
export type CreateHearingBody = z.infer<typeof createHearingBody>;

export const patchHearingBody = exactObject(
  {
    ...hearingFields,
    date: isoDate.optional(),
    outcome: plainTextField(1000, 'Outcome').optional(),
  },
  { atLeastOne: true },
);
export type PatchHearingBody = z.infer<typeof patchHearingBody>;

export const listHearingsQuery = z
  .object({ when: z.enum(['upcoming', 'past']).optional(), cursor, limit })
  .strict();
export type ListHearingsQuery = z.infer<typeof listHearingsQuery>;

// --- Case notes -------------------------------------------------------------------------------
export const NOTE_MAX = 5000;
export const createNoteBody = exactObject({
  body: requiredText(NOTE_MAX, 'Note'),
  internal: z.boolean().optional(),
});
export type CreateNoteBody = z.infer<typeof createNoteBody>;

export const patchNoteBody = exactObject(
  { body: requiredText(NOTE_MAX, 'Note').optional(), internal: z.boolean().optional() },
  { atLeastOne: true },
);
export type PatchNoteBody = z.infer<typeof patchNoteBody>;

export const pageQuery = z.object({ cursor, limit }).strict();
export type PageQuery = z.infer<typeof pageQuery>;

// --- Fees -------------------------------------------------------------------------------------
/** ₹100 crore: a sanity limit, not a business rule. */
export const MAX_AMOUNT_PAISE = 100_000_000_000;
const feeFields = {
  date: isoDate,
  label: requiredLine(120, 'Label'),
  amountPaise: z.number().int().min(1).max(MAX_AMOUNT_PAISE),
  received: z.boolean().optional(),
};
export const createFeeBody = exactObject(feeFields);
export type CreateFeeBody = z.infer<typeof createFeeBody>;

export const patchFeeBody = exactObject(
  {
    date: feeFields.date.optional(),
    label: feeFields.label.optional(),
    amountPaise: feeFields.amountPaise.optional(),
    received: feeFields.received,
  },
  { atLeastOne: true },
);
export type PatchFeeBody = z.infer<typeof patchFeeBody>;

// --- Responses (also used by OpenAPI) ---------------------------------------------------------
export const caseClient = z.object({
  name: z.string().nullable(),
  phone: z.string().nullable(),
  linked: z.boolean(),
  invitedAt: z.string().nullable(),
});

export const nextHearing = z.object({ date: z.string(), purpose: z.string().nullable() });

export const caseItem = z.object({
  id: z.string().uuid(),
  title: z.string(),
  caseNo: z.string().nullable(),
  cnr: z.string().nullable(),
  court: courtItemLive.nullable(),
  courtroom: z.string().nullable(),
  judge: z.string().nullable(),
  type: z.enum(CASE_TYPES).nullable(),
  act: z.string().nullable(),
  stage: z.string().nullable(),
  opponent: z.string().nullable(),
  filedOn: z.string().nullable(),
  nextHearingOn: z.string().nullable(),
  nextHearing: nextHearing.nullable(),
  hearingStatus: z.enum(HEARING_STATUSES),
  disposed: z.boolean(),
  sharedWithClient: z.boolean(),
  feesSharedWithClient: z.boolean(),
  client: caseClient.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});
export type CaseItem = z.infer<typeof caseItem>;

export const hearingItem = z.object({
  id: z.string().uuid(),
  caseId: z.string().uuid(),
  date: z.string(),
  purpose: z.string().nullable(),
  courtroom: z.string().nullable(),
  itemNo: z.number().int().nullable(),
  outcome: z.string().nullable(),
  /** Module 17: 'court' = added from court data (label "From court"); 'manual' = by the advocate. */
  source: z.enum(['manual', 'court']),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HearingItem = z.infer<typeof hearingItem>;

export const caseNoteItem = z.object({
  id: z.string().uuid(),
  body: z.string(),
  internal: z.boolean(),
  author: z.object({ id: z.string().uuid(), fullName: z.string().nullable() }),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CaseNoteItem = z.infer<typeof caseNoteItem>;

export const feeEntryItem = z.object({
  id: z.string().uuid(),
  date: z.string(),
  label: z.string(),
  amountPaise: z.number().int(),
  received: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FeeEntryItem = z.infer<typeof feeEntryItem>;

export const feeTotals = z.object({
  feeTotalPaise: z.number().int(),
  feeReceivedPaise: z.number().int(),
  feeBalancePaise: z.number().int(),
});
export type FeeTotals = z.infer<typeof feeTotals>;

/** Module 15: the linked client's account. Name + photo only: never their phone or email. */
export const caseClientAccount = z.object({
  id: z.string().uuid(),
  name: z.string(),
  photoUrl: z.string().nullable(),
});

export const caseDetailClient = caseClient.extend({ account: caseClientAccount.nullable() });

export const caseDetail = caseItem.extend({
  client: caseDetailClient.nullable(),
  hearings: z.array(hearingItem),
  notes: z.array(caseNoteItem),
  fees: feeTotals,
  documentCount: z.number().int(),
});
export type CaseDetail = z.infer<typeof caseDetail>;

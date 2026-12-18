import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { indianMobile } from '../../lib/phone.js';
import { optionalLine, plainTextField, requiredLine } from '../../lib/plainText.js';
import { CASE_TYPES } from '../cases/cases.schemas.js';
import { CLOSED_REASONS, LEAD_STAGES, STAGE_ROUTE_TARGETS } from './lead-stage.js';

/** spec-v2 §5.2 value lists. */
export const LEAD_SOURCES = [
  'client_app',
  'referral',
  'walk_in',
  'phone_call',
  'network',
  'other',
] as const;
/** Sources a person can pick in the "Add lead" sheet (client_app is set by the server only). */
export const MANUAL_SOURCES = ['referral', 'walk_in', 'phone_call', 'network', 'other'] as const;
export const MATTER_TYPES = CASE_TYPES;
export const CONSULTATION_MODES = ['in_person', 'call', 'video'] as const;
export const ACTIVITY_KINDS = [
  'created',
  'called',
  'whatsapp',
  'chat',
  'note',
  'stage_changed',
  'consultation_booked',
  'quote_sent',
  'reminder_set',
  'converted',
  'referred',
  'closed',
  'reopened',
] as const;
/** Kinds the app logs itself (POST /activities). */
export const LOGGED_KINDS = ['called', 'whatsapp', 'chat', 'note'] as const;
/** Logged kinds that count as a first contact (new → contacted). */
export const CONTACT_KINDS = ['called', 'whatsapp', 'chat'] as const;

const limit = z.coerce.number().int().min(1).max(50).default(20);
const cursor = z.string().max(400).optional();
const email = z.string().trim().toLowerCase().email().max(254);
const futureInstant = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v))
  .refine((d) => d.getTime() > Date.now(), { message: 'Pick a time in the future.' })
  .refine((d) => d.getTime() <= Date.now() + 366 * 24 * 3600_000, {
    message: 'Pick a time within a year.',
  });

const leadFields = {
  name: requiredLine(120, 'Name'),
  phone: indianMobile.nullable().optional(),
  email: email.nullable().optional(),
  matterType: z.enum(MATTER_TYPES).nullable().optional(),
  area: optionalLine(120, 'Area').optional(),
  sourceDetail: optionalLine(120, 'Source detail').optional(),
  enquiry: plainTextField(2000, 'Enquiry').optional(),
};

/** POST /v1/leads (spec-v2 §5.3). */
export const createLeadBody = exactObject({ ...leadFields, source: z.enum(MANUAL_SOURCES) });
export type CreateLeadBody = z.infer<typeof createLeadBody>;

/** PATCH /v1/leads/:id: contact or enquiry fields. */
export const patchLeadBody = exactObject(
  { ...leadFields, name: leadFields.name.optional() },
  { atLeastOne: true },
);
export type PatchLeadBody = z.infer<typeof patchLeadBody>;

export const leadParams = z.object({ id: z.string().uuid() }).strict();

export const listLeadsQuery = z
  .object({
    /** Default `open`; with `deleted=true` the default is `all`. */
    stage: z.enum(['open', 'all', ...LEAD_STAGES]).optional(),
    q: z.string().trim().min(2).max(80).optional(),
    source: z.enum(LEAD_SOURCES).optional(),
    /** Leads from the client app: asked me directly, or an open request I accepted (15d). */
    origin: z.enum(['direct', 'open_request']).optional(),
    matterType: z.enum(MATTER_TYPES).optional(),
    /** `true` = "Recently deleted": deleted in the last 30 days, newest delete first. */
    deleted: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    cursor,
    limit,
  })
  .strict();
export type ListLeadsQuery = z.infer<typeof listLeadsQuery>;

export const stageBody = exactObject({
  stage: z.enum(STAGE_ROUTE_TARGETS),
  reason: z.enum(CLOSED_REASONS).optional(),
}).superRefine((v, ctx) => {
  if (v.stage === 'closed' && !v.reason) {
    ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Pick why the lead is closed.' });
  }
  if (v.stage === 'closed' && v.reason === 'referred') {
    ctx.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'Use Refer to pass a lead to another advocate.',
    });
  }
  if (v.stage === 'contacted' && v.reason) {
    ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Only a closed lead has a reason.' });
  }
});
export type StageBody = z.infer<typeof stageBody>;

export const activityBody = exactObject({
  kind: z.enum(LOGGED_KINDS),
  text: plainTextField(1000, 'Text').optional(),
}).superRefine((v, ctx) => {
  if (v.kind === 'note' && !v.text) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'Write the note.' });
  }
});
export type ActivityBody = z.infer<typeof activityBody>;

export const consultationBody = exactObject({
  startsAt: futureInstant,
  durationMin: z.number().int().min(5).max(480),
  mode: z.enum(CONSULTATION_MODES),
  place: optionalLine(200, 'Place').optional(),
});
export type ConsultationBody = z.infer<typeof consultationBody>;

export const quoteBody = exactObject({
  amountPaise: z.number().int().min(0).max(100_000_000_000),
  note: plainTextField(1000, 'Note').optional(),
});
export type QuoteBody = z.infer<typeof quoteBody>;

export const convertBody = exactObject({
  title: requiredLine(200, 'Title').optional(),
  caseType: z.enum(CASE_TYPES).optional(),
  courtId: z.string().uuid().optional(),
});
export type ConvertBody = z.infer<typeof convertBody>;

export const reminderBody = exactObject({ at: futureInstant.nullable() });
export type ReminderBody = z.infer<typeof reminderBody>;

export const referBody = exactObject({
  advocateId: z.string().uuid(),
  note: plainTextField(1000, 'Note').optional(),
});
export type ReferBody = z.infer<typeof referBody>;

// --- Responses ---------------------------------------------------------------------------------

export const leadSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  matterType: z.enum(MATTER_TYPES).nullable(),
  area: z.string().nullable(),
  source: z.enum(LEAD_SOURCES),
  sourceDetail: z.string().nullable(),
  enquiry: z.string().nullable(),
  openRequestId: z
    .string()
    .uuid()
    .nullable()
    .describe('Set when it came from an open client request the advocate accepted.'),
  stage: z.enum(LEAD_STAGES),
  nextStep: z.string(),
  feeQuotedPaise: z.number().int().nullable(),
  consultationAt: z.string().nullable(),
  consultationMode: z.enum(CONSULTATION_MODES).nullable(),
  followUpAt: z.string().nullable(),
  caseId: z.string().uuid().nullable(),
  closedReason: z.enum(CLOSED_REASONS).nullable(),
  receivedAt: z.string(),
  updatedAt: z.string(),
  /** Set only in "Recently deleted" (`?deleted=true`). */
  deletedAt: z.string().nullable(),
});
export type Lead = z.infer<typeof leadSchema>;

export const activitySchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(ACTIVITY_KINDS),
  text: z.string().nullable(),
  data: z.record(z.unknown()),
  actorId: z.string().uuid().nullable(),
  at: z.string(),
});
export type LeadActivity = z.infer<typeof activitySchema>;

export const leadDetailSchema = leadSchema.extend({ activities: z.array(activitySchema) });
export type LeadDetail = z.infer<typeof leadDetailSchema>;

export const leadSummarySchema = z.object({
  open: z.number().int(),
  retained: z.number().int(),
  feesQuotedPaise: z.number().int(),
  byStage: z.object(
    Object.fromEntries(LEAD_STAGES.map((s) => [s, z.number().int()])) as Record<
      (typeof LEAD_STAGES)[number],
      z.ZodNumber
    >,
  ),
});
export type LeadSummary = z.infer<typeof leadSummarySchema>;

export const convertResponse = z.object({
  caseId: z.string().uuid(),
  /** Module 15c: true when the case was linked to (and shared with) the client's account. */
  clientLinked: z.boolean(),
  lead: leadSchema,
});

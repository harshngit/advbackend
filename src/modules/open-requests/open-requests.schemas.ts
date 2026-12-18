import { z } from 'zod';
import { NEARBY } from '../../config/nearby.js';
import { exactObject } from '../../lib/exactObject.js';
import { latLngBody } from '../../lib/geo.js';
import { plainTextField, requiredLine, requiredText } from '../../lib/plainText.js';
import { advocateCard } from '../advocates/nearby.schemas.js';
import { PREFERRED_MODES } from '../consultations/consultations.schemas.js';
import { MATTER_TYPES } from '../leads/leads.schemas.js';

/** Module 15d: open client requests (plans/15d-open-requests.md). */
export const URGENCIES = ['today', 'this_week', 'flexible'] as const;
export const REQUEST_STATUSES = ['open', 'full', 'closed', 'expired', 'removed'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export const CLOSE_REASONS = ['found_advocate', 'not_needed', 'other'] as const;

export const requestParams = z.object({ id: z.string().uuid() }).strict();

const page = {
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};

const fields = {
  matterType: z.enum(MATTER_TYPES),
  description: requiredText(500, 'Description').pipe(
    z.string().refine((v) => Array.from(v).length >= 20, {
      message: 'Describe your matter in at least 20 characters.',
    }),
  ),
  areaText: requiredLine(80, 'Area'),
  preferredMode: z.enum(PREFERRED_MODES),
};

export const createRequestBody = exactObject({
  ...fields,
  urgency: z.enum(URGENCIES),
  ...latLngBody,
});
export type CreateRequestBody = z.infer<typeof createRequestBody>;

export const updateRequestBody = exactObject(
  {
    matterType: fields.matterType.optional(),
    description: fields.description.optional(),
    areaText: fields.areaText.optional(),
    preferredMode: fields.preferredMode.optional(),
  },
  { atLeastOne: true },
);
export type UpdateRequestBody = z.infer<typeof updateRequestBody>;

export const closeRequestBody = exactObject({
  reason: z.enum(CLOSE_REASONS),
  /** Optional, with found_advocate: which of the advocates who accepted. */
  advocateId: z.string().uuid().optional(),
}).superRefine((v, ctx) => {
  if (v.advocateId && v.reason !== 'found_advocate') {
    ctx.addIssue({
      code: 'custom',
      path: ['advocateId'],
      message: 'Send advocateId only with reason found_advocate.',
    });
  }
});
export type CloseRequestBody = z.infer<typeof closeRequestBody>;

export const mineQuery = z
  .object({ status: z.enum(['active', 'ended', 'all']).default('all'), ...page })
  .strict();
export type MineQuery = z.infer<typeof mineQuery>;

const matterList = z
  .preprocess(
    (v) => (typeof v === 'string' ? v.split(',') : v),
    z.array(z.enum(MATTER_TYPES)).min(1).max(MATTER_TYPES.length).optional(),
  )
  .optional();

export const feedQuery = z
  .object({
    matterType: matterList,
    radiusKm: z.coerce
      .number()
      .refine((v) => (NEARBY.radiusOptionsKm as readonly number[]).includes(v), {
        message: `Use one of ${NEARBY.radiusOptionsKm.join(', ')}.`,
      })
      .default(NEARBY.defaultRadiusKm),
    urgency: z.enum(URGENCIES).optional(),
    postedWithin: z.enum(['24h', '3d', '7d']).optional(),
    /** true = only the ones I hid (any distance). */
    hidden: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    sort: z.enum(['newest', 'distance']).default('newest'),
    ...page,
  })
  .strict();
export type FeedQuery = z.infer<typeof feedQuery>;

export const reportRequestBody = exactObject({
  reason: z.enum(['fake', 'spam', 'offensive', 'other']),
  note: plainTextField(500, 'Note').optional(),
});
export type ReportRequestBody = z.infer<typeof reportRequestBody>;

export const acceptedQuery = z.object(page).strict();
export type AcceptedQuery = z.infer<typeof acceptedQuery>;

/** The cost the app showed: a different one now → 409 PRICE_CHANGED. */
export const acceptBody = exactObject({ credits: z.number().int().min(0).max(1000) });
export type AcceptBody = z.infer<typeof acceptBody>;

// --- Responses ---------------------------------------------------------------------------------

const instant = z.string().datetime();

export const myRequest = z.object({
  id: z.string().uuid(),
  matterType: z.enum(MATTER_TYPES),
  description: z.string(),
  areaText: z.string(),
  urgency: z.enum(URGENCIES),
  preferredMode: z.enum(PREFERRED_MODES),
  status: z.enum(REQUEST_STATUSES),
  acceptCount: z.number().int(),
  maxAccepts: z.number().int(),
  createdAt: instant,
  expiresAt: instant,
  endedAt: instant.nullable(),
  closedReason: z.enum(CLOSE_REASONS).nullable(),
  chosenAdvocateId: z.string().uuid().nullable(),
});
export type MyRequest = z.infer<typeof myRequest>;

export const myRequestDetail = myRequest.extend({
  advocates: z
    .array(
      z.object({
        advocate: advocateCard,
        chatThreadId: z.string().uuid().nullable(),
        consultationId: z.string().uuid().nullable(),
        acceptedAt: instant,
      }),
    )
    .describe('Who accepted, first one first. You can chat with each of them.'),
});
export type MyRequestDetail = z.infer<typeof myRequestDetail>;

/** What a verified advocate sees before accepting. Nothing here tells who the client is. */
export const requestCard = z.object({
  id: z.string().uuid(),
  matterType: z.enum(MATTER_TYPES),
  description: z.string(),
  areaText: z.string(),
  urgency: z.enum(URGENCIES),
  preferredMode: z.enum(PREFERRED_MODES),
  distanceKm: z.number().int().nullable().describe('Rounded up to a whole km.'),
  postedAt: instant,
  expiresAt: instant,
  status: z.enum(REQUEST_STATUSES),
  acceptCount: z.number().int(),
  maxAccepts: z.number().int(),
  costCredits: z.number().int(),
  myState: z.enum(['new', 'seen', 'hidden', 'accepted']),
});
export type RequestCard = z.infer<typeof requestCard>;

export const unlockedRequest = requestCard.extend({
  client: z
    .object({ id: z.string().uuid(), name: z.string(), photoUrl: z.string().nullable() })
    .describe('Only after accepting. Phone and email are never shown.'),
  chatThreadId: z.string().uuid().nullable(),
  consultationId: z.string().uuid().nullable(),
  leadId: z.string().uuid().nullable(),
  creditsPaid: z.number().int(),
  acceptedAt: instant,
  refundedAt: instant.nullable(),
});
export type UnlockedRequest = z.infer<typeof unlockedRequest>;

export const feedResponse = z.object({
  items: z.array(requestCard),
  nextCursor: z.string().nullable(),
  locationNeeded: z
    .boolean()
    .describe('true = no live location and no chamber location, so nothing can be matched.'),
});

export const homeResponse = z.object({
  items: z.array(requestCard),
  total: z.number().int().describe('Open requests within 10 km (counted up to 500).'),
  creditBalance: z.number().int(),
  locationNeeded: z.boolean(),
});

import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { optionalLine, plainTextField } from '../../lib/plainText.js';
import { MATTER_TYPES } from '../leads/leads.schemas.js';

/** Module 15a: consultation requests (spec-v2 §2 / §5, plans/15-consultations.md). */
export const CONSULTATION_STATUSES = [
  'pending',
  'proposed',
  'accepted',
  'declined',
  'withdrawn',
  'expired',
  'cancelled',
  'completed',
  'no_show',
] as const;
export type ConsultationStatus = (typeof CONSULTATION_STATUSES)[number];
/** Statuses that still wait for a reply (count toward the open limit, can expire). */
export const OPEN_STATUSES = ['pending', 'proposed'] as const;
/** Statuses with ended_at set (purged 24 months later). */
export const ENDED_STATUSES = [
  'declined',
  'withdrawn',
  'expired',
  'cancelled',
  'completed',
  'no_show',
] as const;
export const PREFERRED_MODES = ['in_person', 'call', 'video', 'chat'] as const;
export const BOOKED_MODES = ['in_person', 'call', 'video'] as const;
export const LIST_STATUS_FILTERS = [
  'open',
  'pending',
  'proposed',
  'accepted',
  'ended',
  'all',
] as const;

const instant = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v));
const futureInstant = instant
  .refine((d) => d.getTime() > Date.now(), { message: 'Pick a time in the future.' })
  .refine((d) => d.getTime() <= Date.now() + 366 * 24 * 3600_000, {
    message: 'Pick a time within a year.',
  });

export const consultationParams = z.object({ id: z.string().uuid() });

export const createConsultationBody = exactObject({
  advocateId: z.string().uuid(),
  matterType: z.enum(MATTER_TYPES),
  description: plainTextField(2000, 'Description').pipe(
    z.string().refine((v) => Array.from(v).length >= 10, {
      message: 'Describe your matter in at least 10 characters.',
    }),
  ),
  preferredMode: z.enum(PREFERRED_MODES),
  /** One optional proposed time from the client. */
  preferredAt: futureInstant.optional(),
  /** The client's position, only to show the distance to the advocate (not stored). */
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
}).superRefine((v, ctx) => {
  if ((v.lat === undefined) !== (v.lng === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['lat'], message: 'Send lat and lng together.' });
  }
});
export type CreateConsultationBody = z.infer<typeof createConsultationBody>;

export const listConsultationsQuery = z
  .object({
    /** Default `open` (pending + proposed). `ended` = declined, withdrawn, expired. */
    status: z.enum(LIST_STATUS_FILTERS).default('open'),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type ListConsultationsQuery = z.infer<typeof listConsultationsQuery>;

const slotFields = {
  startsAt: futureInstant,
  durationMin: z.number().int().min(5).max(480),
  mode: z.enum(BOOKED_MODES),
  place: optionalLine(200, 'Place').optional(),
};

/** Accept with no time (talk first) or with a time (booked at once, no client confirm). */
export const acceptBody = exactObject({
  startsAt: slotFields.startsAt.optional(),
  durationMin: slotFields.durationMin.optional(),
  mode: slotFields.mode.optional(),
  place: slotFields.place,
}).superRefine((v, ctx) => {
  if (v.startsAt === undefined) {
    for (const k of ['durationMin', 'mode', 'place'] as const) {
      if (v[k] !== undefined && v[k] !== null) {
        ctx.addIssue({ code: 'custom', path: [k], message: 'Send startsAt with this field.' });
      }
    }
    return;
  }
  if (v.durationMin === undefined) {
    ctx.addIssue({ code: 'custom', path: ['durationMin'], message: 'Duration is required.' });
  }
  if (v.mode === undefined) {
    ctx.addIssue({ code: 'custom', path: ['mode'], message: 'Mode is required.' });
  }
});
export type AcceptBody = z.infer<typeof acceptBody>;

export const proposeBody = exactObject(slotFields);
export type ProposeBody = z.infer<typeof proposeBody>;

export const declineBody = exactObject({
  reason: optionalLine(300, 'Reason').optional(),
});
export type DeclineBody = z.infer<typeof declineBody>;

export const withdrawBody = exactObject({
  reason: optionalLine(300, 'Reason').optional(),
});
export type WithdrawBody = z.infer<typeof withdrawBody>;

export const confirmBody = exactObject({});

/** 15b: a new time for a booked consultation; duration / mode / place default to the booked ones. */
export const rescheduleBody = exactObject({
  startsAt: slotFields.startsAt,
  durationMin: slotFields.durationMin.optional(),
  mode: slotFields.mode.optional(),
  place: slotFields.place,
});
export type RescheduleBody = z.infer<typeof rescheduleBody>;

export const cancelBody = exactObject({
  reason: optionalLine(200, 'Reason').optional(),
});
export type CancelBody = z.infer<typeof cancelBody>;

export const emptyBody = exactObject({});

// --- response --------------------------------------------------------------------------------
const person = z.object({
  id: z.string().uuid().nullable(),
  name: z.string(),
  photoUrl: z.string().url().nullable(),
});

export const consultationSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(CONSULTATION_STATUSES),
  matterType: z.enum(MATTER_TYPES),
  description: z.string().nullable(),
  preferredMode: z.enum(PREFERRED_MODES),
  preferredAt: z.string().datetime().nullable(),
  startsAt: z.string().datetime().nullable(),
  durationMin: z.number().int().nullable(),
  mode: z.enum(BOOKED_MODES).nullable(),
  place: z.string().nullable(),
  expiresAt: z.string().datetime().nullable(),
  client: person,
  advocate: person.extend({ area: z.string().nullable() }),
  distanceKm: z.number().nullable(),
  chatThreadId: z.string().uuid().nullable(),
  leadId: z.string().uuid().nullable(),
  declineReason: z.string().nullable(),
  endReason: z.string().nullable(),
  endedBy: z.enum(['client', 'advocate', 'system']).nullable(),
  videoAvailable: z.boolean(),
  createdAt: z.string().datetime(),
  respondedAt: z.string().datetime().nullable(),
  endedAt: z.string().datetime().nullable(),
  /** 15b: an open reschedule proposal (the booked time stays until it is confirmed). */
  reschedule: z
    .object({
      startsAt: z.string().datetime(),
      durationMin: z.number().int(),
      mode: z.enum(BOOKED_MODES),
      place: z.string().nullable(),
      proposedBy: z.enum(['client', 'advocate']),
      proposedAt: z.string().datetime(),
    })
    .nullable(),
});
export type Consultation = z.infer<typeof consultationSchema>;

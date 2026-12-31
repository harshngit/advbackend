import { z } from 'zod';
import { SOS } from '../../config/sos.js';
import { latLngBody } from '../../lib/geo.js';
import { indianMobile } from '../../lib/phone.js';
import { exactObject } from '../../lib/exactObject.js';
import { plainTextField, requiredText } from '../../lib/plainText.js';

const category = z.enum(['A', 'B']);
const point = z
  .object({
    ...latLngBody,
    accuracyM: z.number().min(0).max(5000).nullish(),
  })
  .strict();
const timedPoint = point
  .extend({ recordedAt: z.string().datetime({ offset: true }).nullish() })
  .strict();

export const idParams = z.object({ id: z.string().uuid() });
export const callParams = z.object({ id: z.string().uuid(), callId: z.string().uuid() });

/**
 * The SOS message. Parts not sent stay as they are:
 *  - text (1–500) and/or audio (sos_audio; audioFileId, or the older name fileId): either one
 *    replaces both;
 *  - imageFileIds: up to 5 sos_image files, replaces the list ([] removes them);
 *  - videoFileId: one sos_video (null removes it) + videoThumbFileId (sos_video_thumb).
 */
export const sosMessageBody = exactObject(
  {
    text: requiredText(500, 'Message').optional(),
    fileId: z.string().uuid().optional(),
    audioFileId: z.string().uuid().optional(),
    imageFileIds: z.array(z.string().uuid()).max(5, 'At most 5 photos.').optional(),
    videoFileId: z.string().uuid().nullable().optional(),
    videoThumbFileId: z.string().uuid().nullable().optional(),
  },
  { atLeastOne: true },
);
export const sosImageBody = z.object({ fileId: z.string().uuid() }).strict();
export const sosImageParams = z.object({ id: z.string().uuid(), fileId: z.string().uuid() });
export type SosMessageBody = z.infer<typeof sosMessageBody>;

export const createSosBody = z
  .object({
    category: category.optional(),
    location: point,
    addressText: plainTextField(200, 'Address').optional(),
    note: plainTextField(500, 'Note').optional(),
    countdownSec: z.number().int().min(SOS.countdown.minSec).max(SOS.countdown.maxSec).optional(),
    /** Optional SOS message, same rules as POST /v1/sos/:id/message. */
    message: sosMessageBody.optional(),
  })
  .strict();
export type CreateSosBody = z.infer<typeof createSosBody>;

export const cancelBody = z.object({ reason: z.string().trim().max(200).optional() }).strict();
export const resolveBody = z.object({ resolution: z.literal('marked_safe') }).strict();
export const locationBody = z.object({ points: z.array(timedPoint).min(1).max(20) }).strict();
export type LocationBody = z.infer<typeof locationBody>;

export const statusBody = z
  .object({
    status: z.enum(['on_the_way', 'reached']),
    location: point.optional(),
    etaSec: z
      .number()
      .int()
      .min(0)
      .max(24 * 3600)
      .optional(),
  })
  .strict();
export type StatusBody = z.infer<typeof statusBody>;
export const reasonBody = z.object({ reason: z.string().trim().max(300).optional() }).strict();
export const falseAlertBody = z.object({ note: z.string().trim().max(500).optional() }).strict();

export const historyQuery = z
  .object({
    role: z.enum(['raised', 'responded']).default('raised'),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type HistoryQuery = z.infer<typeof historyQuery>;

export const settingsBody = z
  .object({
    countdownSec: z.number().int().min(SOS.countdown.minSec).max(SOS.countdown.maxSec),
    defaultCategory: category,
    shareLiveLocation: z.boolean(),
    smsFallback: z.boolean(),
    criticalAlerts: z.boolean(),
    notifyBarAssociation: z.boolean(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field.');
export type SettingsBody = z.infer<typeof settingsBody>;

// Trusted contacts
export const CONTACTS_MAX = 10;
export const contactBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    relation: z.string().trim().max(40).nullish(),
    phone: indianMobile,
    group: z.string().trim().max(40).nullish(),
  })
  .strict();
export type ContactBody = z.infer<typeof contactBody>;
export const patchContactBody = contactBody
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field.');
export type PatchContactBody = z.infer<typeof patchContactBody>;
export const orderBody = z
  .object({ ids: z.array(z.string().uuid()).min(1).max(CONTACTS_MAX) })
  .strict()
  .refine((v) => new Set(v.ids).size === v.ids.length, 'Each id only once.');
export const confirmLinkBody = z.object({ confirm: z.boolean() }).strict();

// Calls
export const startCallBody = z
  .object({ calleeId: z.string().uuid().optional() })
  .strict()
  .default({});

// Admin
export const adminListQuery = z
  .object({
    status: z
      .enum(['countdown', 'active', 'responding', 'resolved', 'cancelled', 'false_alert', 'open'])
      .optional(),
    category: category.optional(),
    requesterType: z.enum(['client', 'advocate']).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    falseAlertReported: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AdminListQuery = z.infer<typeof adminListQuery>;
export const adminReasonBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
export const reviewBody = z
  .object({ decision: z.enum(['confirm', 'dismiss']), note: z.string().trim().max(500).optional() })
  .strict();
export const userIdParams = z.object({ id: z.string().uuid() });

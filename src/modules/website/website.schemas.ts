import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { normalizePlainText, normalizeSingleLine, requiredLine } from '../../lib/plainText.js';

/** Website: the landing page's contact form + legal pages (by slug). */

export const CONTACT_STATUSES = ['new', 'read', 'replied', 'spam'] as const;
/** The form's "I am": Advocate | Client | Law firm or other. */
export const CONTACT_SENDER_TYPES = ['advocate', 'client', 'other'] as const;
export const LEGAL_STATUSES = ['draft', 'published'] as const;
/** The pages made by migration 052, as empty drafts. */
export const SEEDED_LEGAL_SLUGS = [
  'terms',
  'privacy-policy',
  'refund-policy',
  'community-guidelines',
  'disclaimer',
  'delete-account',
  'about',
] as const;

/** Tags and anything that looks like one are removed; the rest stays plain text. */
export function stripHtml(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-z!?/][^>]*>/gi, ' ')
    .replace(/[<>]/g, ' ');
}

const chars = (v: string) => Array.from(v).length;
const lengthBetween = (min: number, max: number, label: string) =>
  z.string().refine((v) => chars(v) >= min && chars(v) <= max, {
    message: `${label} must be ${min}-${max} characters.`,
  });

/** One line, HTML removed, spaces collapsed. */
const cleanLine = (min: number, max: number, label: string) =>
  z
    .string({ required_error: `${label} is required.` })
    .max(5_000)
    .transform((v) => normalizeSingleLine(stripHtml(v)))
    .pipe(lengthBetween(min, max, label));

/** Indian mobile (required): 10 digits starting 6-9, optionally +91 (spaces / dashes ignored). */
const contactPhone = z
  .string({ required_error: 'Mobile number is required.' })
  .max(30)
  .transform((v, ctx) => {
    const compact = v.replace(/[\s\-().]/g, '');
    const m = /^(?:\+91)?([6-9]\d{9})$/.exec(compact);
    if (!m) {
      ctx.addIssue({
        code: 'custom',
        message: 'Enter a 10-digit Indian mobile number (optionally with +91).',
      });
      return z.NEVER;
    }
    return `+91${m[1]}`;
  });

const optionalEmail = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .transform((v) => (v === '' ? null : v))
  .pipe(z.string().email('Enter a valid email address.').nullable())
  .nullable()
  .optional();

export const contactBody = exactObject({
  /** I am: advocate | client | other (law firm or other). */
  senderType: z.enum(CONTACT_SENDER_TYPES, {
    errorMap: () => ({ message: 'Choose Advocate, Client or Law firm or other.' }),
  }),
  name: cleanLine(2, 100, 'Name'),
  /** Mobile number (required). */
  phone: contactPhone,
  /** Optional. */
  email: optionalEmail,
  /** Optional. */
  city: z
    .string()
    .max(1_000)
    .transform((v) => normalizeSingleLine(stripHtml(v)))
    .pipe(z.string().refine((v) => chars(v) <= 100, 'City can be at most 100 characters.'))
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
  message: z
    .string({ required_error: 'Message is required.' })
    .max(20_000)
    .transform((v) => normalizePlainText(stripHtml(v)))
    .pipe(lengthBetween(10, 2000, 'Message')),
  /** "Advo360 may use these details to contact me about this inquiry." Must be true. */
  consent: z.literal(true, {
    errorMap: () => ({ message: 'Please agree that we may contact you about this inquiry.' }),
  }),
  /** Honeypot: hidden on the page. Filled in = a bot: answered like a success, nothing saved. */
  website: z.string().max(2_000).optional(),
});
export type ContactBody = z.infer<typeof contactBody>;

export const contactOk = z.object({ ok: z.literal(true) });

// ----------------------------------------------------------------- admin: contact submissions

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Not a real date.');

export const adminContactQuery = z
  .object({
    status: z.enum(CONTACT_STATUSES).optional(),
    /** India dates (YYYY-MM-DD), inclusive. */
    from: isoDate.optional(),
    to: isoDate.optional(),
    /** Part of the name, email or mobile number. */
    q: z.string().trim().min(1).max(100).optional(),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export type AdminContactQuery = z.infer<typeof adminContactQuery>;

export const idParams = z.object({ id: z.string().uuid() }).strict();

export const updateContactBody = exactObject(
  {
    status: z.enum(CONTACT_STATUSES).optional(),
    /** Only for admins; never shown to the sender. null / "" clears it. */
    internalNote: z
      .string()
      .max(5_000)
      .transform(normalizePlainText)
      .pipe(
        z.string().refine((v) => chars(v) <= 2000, 'Internal note can be at most 2000 characters.'),
      )
      .transform((v) => (v === '' ? null : v))
      .nullable()
      .optional(),
  },
  { atLeastOne: true },
);
export type UpdateContactBody = z.infer<typeof updateContactBody>;

const adminRef = z.object({ id: z.string().uuid(), name: z.string() }).nullable();

export const contactListItem = z.object({
  id: z.string().uuid(),
  senderType: z.enum(CONTACT_SENDER_TYPES),
  name: z.string(),
  phone: z.string(),
  email: z.string().nullable(),
  city: z.string().nullable(),
  /** The first 140 characters of the message. */
  messagePreview: z.string(),
  status: z.enum(CONTACT_STATUSES),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const contactDetail = contactListItem.omit({ messagePreview: true }).extend({
  message: z.string(),
  /** When the sender agreed to be contacted about this inquiry. */
  consentAt: z.string(),
  internalNote: z.string().nullable(),
  userAgent: z.string().nullable(),
  handledBy: adminRef,
  handledAt: z.string().nullable(),
});
export type ContactListItem = z.infer<typeof contactListItem>;
export type ContactDetail = z.infer<typeof contactDetail>;

// ----------------------------------------------------------------------------- legal pages

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const slugField = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(SLUG_PATTERN, 'Use lowercase letters, digits and single hyphens (e.g. privacy-policy).');
export const slugParams = z.object({ slug: slugField }).strict();
export const versionParams = z
  .object({ slug: slugField, version: z.coerce.number().int().min(1).max(1_000_000) })
  .strict();
/** Public routes: any text; an unknown or badly formed slug is simply 404. */
export const publicSlugParams = z.object({ slug: z.string().max(200) }).strict();

const LEGAL_CONTENT_MAX = 100_000;
/** Markdown as written: no raw HTML, links only https:// or mailto:. May be empty in a draft. */
export const legalContent = z
  .string()
  .max(200_000)
  .transform(normalizePlainText)
  .pipe(
    z
      .string()
      .refine((v) => chars(v) <= LEGAL_CONTENT_MAX, {
        message: `Content can be at most ${LEGAL_CONTENT_MAX} characters.`,
      })
      .superRefine((v, ctx) => {
        if (/<\s*[a-z!/?]/i.test(v)) {
          ctx.addIssue({ code: 'custom', message: 'HTML is not allowed. Use Markdown.' });
        }
        if (
          /\]\(\s*(?!https:\/\/|mailto:)[^)]*\)/i.test(v) ||
          /(?:javascript|data|vbscript):/i.test(v)
        ) {
          ctx.addIssue({ code: 'custom', message: 'Links must start with https:// or mailto:.' });
        }
      }),
  );

export const saveLegalBody = exactObject({
  title: requiredLine(200, 'Title'),
  content: legalContent,
});
export type SaveLegalBody = z.infer<typeof saveLegalBody>;

export const createLegalBody = exactObject({
  slug: slugField,
  title: requiredLine(200, 'Title'),
  content: legalContent.optional(),
});
export type CreateLegalBody = z.infer<typeof createLegalBody>;

export const legalAdminItem = z.object({
  slug: z.string(),
  title: z.string(),
  /** draft = never published; published = a version is live (the draft may have newer edits). */
  status: z.enum(LEGAL_STATUSES),
  /** The live version number; 0 = never published. */
  version: z.number().int(),
  /** The draft differs from the live version (or there is no live version yet). */
  hasUnpublishedChanges: z.boolean(),
  publishedAt: z.string().nullable(),
  updatedAt: z.string(),
  updatedBy: adminRef,
});
export const legalVersionItem = z.object({
  version: z.number().int(),
  title: z.string(),
  publishedAt: z.string(),
  publishedBy: adminRef,
});
export const legalAdminDetail = legalAdminItem.extend({
  /** The working draft (Markdown). */
  content: z.string(),
  /** Every published version, newest first (content: GET …/versions/{version}). */
  versions: z.array(legalVersionItem),
});
export const legalVersionDetail = legalVersionItem.extend({
  slug: z.string(),
  content: z.string(),
  contentHtml: z.string(),
});
export type LegalAdminItem = z.infer<typeof legalAdminItem>;
export type LegalAdminDetail = z.infer<typeof legalAdminDetail>;

export const publicLegalItem = z.object({
  slug: z.string(),
  title: z.string(),
  updatedAt: z.string(),
});
export const publicLegalPage = z.object({
  slug: z.string(),
  title: z.string(),
  /** Markdown. */
  content: z.string(),
  /** The same content as HTML: sanitised (no scripts, no raw HTML, https / mailto links only). */
  contentHtml: z.string(),
  version: z.number().int(),
  updatedAt: z.string(),
});

import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { NEWS_CATEGORIES } from '../../config/legal-news.js';
import { optionalLine, requiredLine, requiredText } from '../../lib/plainText.js';

/** Module 20a: legal updates + bookmarks (plans/20-library.md, reduced scope). */
export const UPDATE_CATEGORIES = [
  'judgment',
  'legislation',
  'notification',
  'court_practice',
  'bar_council',
  'other',
  // Module 20c (news, usable by editorial too).
  ...NEWS_CATEGORIES,
] as const;
export const UPDATE_STATUSES = ['draft', 'published', 'archived'] as const;
export const BOOKMARK_TARGETS = ['legal_update'] as const;

const page = {
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};
export const idParams = z.object({ id: z.string().uuid() }).strict();

/** Markdown as written: no raw HTML, links only https. */
const markdown = requiredText(20_000, 'Body').superRefine((v, ctx) => {
  if (/<\s*[a-z!/?]/i.test(v)) {
    ctx.addIssue({ code: 'custom', message: 'HTML is not allowed. Use Markdown.' });
  }
  if (/\]\(\s*(?!https:\/\/)[^)]*\)/i.test(v) || /(?:javascript|data):/i.test(v)) {
    ctx.addIssue({ code: 'custom', message: 'Links must start with https://.' });
  }
});
const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((v) => v.startsWith('https://'), { message: 'Use an https:// link.' });

const fields = {
  title: requiredLine(200, 'Title'),
  category: z.enum(UPDATE_CATEGORIES),
  source: requiredLine(80, 'Source'),
  excerpt: requiredText(300, 'Excerpt'),
  bodyMd: markdown,
  court: optionalLine(120, 'Court'),
  sourceUrl: httpsUrl.nullable(),
  /** A PDF uploaded through /v1/admin/files/uploads. */
  fileId: z.string().uuid().nullable(),
};

export const createUpdateBody = exactObject({
  ...fields,
  source: fields.source.default('Advo360 Editorial'),
  court: fields.court.optional(),
  sourceUrl: fields.sourceUrl.optional(),
  fileId: fields.fileId.optional(),
});
export type CreateUpdateBody = z.infer<typeof createUpdateBody>;

export const updateUpdateBody = exactObject({
  /** The version you edited: someone else saved meanwhile → 409 VERSION_CONFLICT. */
  version: z.number().int().min(1),
  title: fields.title.optional(),
  category: fields.category.optional(),
  source: fields.source.optional(),
  excerpt: fields.excerpt.optional(),
  bodyMd: fields.bodyMd.optional(),
  court: fields.court.optional(),
  sourceUrl: fields.sourceUrl.optional(),
  fileId: fields.fileId.optional(),
});
export type UpdateUpdateBody = z.infer<typeof updateUpdateBody>;

export const publishBody = exactObject({
  /** Written by us in our own words: no copied articles, no scraping. Required. */
  originalContent: z.literal(true),
  /** Push `updates.new` to users who turned it on (at most one a day each). Default true. */
  notify: z.boolean().default(true),
});
export type PublishBody = z.infer<typeof publishBody>;

export const listUpdatesQuery = z
  .object({
    category: z.enum(UPDATE_CATEGORIES).optional(),
    q: z.string().trim().min(2).max(80).optional(),
    ...page,
  })
  .strict();
export type ListUpdatesQuery = z.infer<typeof listUpdatesQuery>;

export const adminUpdatesQuery = z
  .object({ status: z.enum(UPDATE_STATUSES).optional(), ...page })
  .strict();
export type AdminUpdatesQuery = z.infer<typeof adminUpdatesQuery>;

export const bookmarkBody = exactObject({
  targetType: z.enum(BOOKMARK_TARGETS),
  targetId: z.string().uuid(),
});
export type BookmarkBody = z.infer<typeof bookmarkBody>;
export const bookmarksQuery = z
  .object({ targetType: z.enum(BOOKMARK_TARGETS).optional(), ...page })
  .strict();
export type BookmarksQuery = z.infer<typeof bookmarksQuery>;

export const adminUploadBody = exactObject({
  purpose: z.literal('legal_update'),
  mime: z.literal('application/pdf'),
  sizeBytes: z
    .number()
    .int()
    .min(1)
    .max(20 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/, 'Lower-case hex SHA-256.'),
});
export type AdminUploadBody = z.infer<typeof adminUploadBody>;

// --- Responses ---------------------------------------------------------------------------------

const instant = z.string().datetime();
const fileRef = z
  .object({ id: z.string().uuid(), sizeBytes: z.number().int(), sha256: z.string() })
  .describe('Open it with GET /v1/files/{id}/url.');

export const updateCard = z.object({
  id: z.string().uuid(),
  title: z.string(),
  category: z.enum(UPDATE_CATEGORIES),
  source: z.string(),
  excerpt: z.string().nullable(),
  court: z.string().nullable(),
  readMins: z.number().int(),
  publishedAt: instant,
  bookmarked: z.boolean(),
});
export type UpdateCard = z.infer<typeof updateCard>;

export const updateDetail = updateCard.extend({
  bodyMd: z.string(),
  sourceUrl: z.string().nullable(),
  file: fileRef.nullable(),
  updatedAt: instant,
});
export type UpdateDetail = z.infer<typeof updateDetail>;

export const adminUpdate = updateDetail.omit({ bookmarked: true, publishedAt: true }).extend({
  status: z.enum(UPDATE_STATUSES),
  version: z.number().int(),
  publishedAt: instant.nullable(),
  notifiedAt: instant.nullable(),
  createdAt: instant,
});
export type AdminUpdate = z.infer<typeof adminUpdate>;

export const revision = z.object({
  version: z.number().int(),
  snapshot: z.record(z.unknown()),
  adminId: z.string().uuid().nullable(),
  createdAt: instant,
});

export const bookmarkItem = z.object({
  targetType: z.enum(BOOKMARK_TARGETS),
  targetId: z.string().uuid(),
  title: z.string(),
  savedAt: instant,
});
export type BookmarkItem = z.infer<typeof bookmarkItem>;

export const uploadTicket = z.object({
  fileId: z.string().uuid(),
  uploadUrl: z.string(),
  method: z.literal('PUT'),
  headers: z.record(z.string()),
  expiresAt: instant,
});

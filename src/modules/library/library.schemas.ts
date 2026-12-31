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
export const UPDATE_STATUSES = ['draft', 'published', 'archived', 'pending', 'rejected'] as const;
/**
 * editorial = an admin's blog (Module 20d: the Blogs tab), written by us; news = imported
 * (Module 20c), title + short description + link only, never edited.
 */
export const SOURCE_TYPES = ['editorial', 'news'] as const;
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
  /** Module 20d: the cover image (purpose blog_cover, /v1/admin/files/uploads). */
  coverFileId: z.string().uuid().nullable(),
  /** Module 20d-2, SEO (admin only): title for search engines / link previews. */
  metaTitle: optionalLine(70, 'Meta title'),
  /** Module 20d-2, SEO (admin only): description for search engines / link previews. */
  metaDescription: optionalLine(160, 'Meta description'),
  /** Module 20d-2, SEO (admin only): the canonical page of this blog. */
  canonicalUrl: httpsUrl.nullable(),
  /** Module 20d-2, SEO (admin only): up to 10 related links. [] clears them. */
  metaLinks: z
    .array(exactObject({ label: requiredLine(80, 'Label'), url: httpsUrl }))
    .max(10)
    .refine((v) => new Set(v.map((l) => l.url)).size === v.length, {
      message: 'The same link is listed twice.',
    }),
};
const metaOptional = {
  metaTitle: fields.metaTitle.optional(),
  metaDescription: fields.metaDescription.optional(),
  canonicalUrl: fields.canonicalUrl.optional(),
  metaLinks: fields.metaLinks.optional(),
};

export const createUpdateBody = exactObject({
  ...fields,
  source: fields.source.default('Advo360 Editorial'),
  court: fields.court.optional(),
  sourceUrl: fields.sourceUrl.optional(),
  fileId: fields.fileId.optional(),
  coverFileId: fields.coverFileId.optional(),
  ...metaOptional,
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
  coverFileId: fields.coverFileId.optional(),
  ...metaOptional,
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
    /** Module 20d: `editorial` = the Blogs tab, `news` = the News tab. Leave out for both. */
    sourceType: z.enum(SOURCE_TYPES).optional(),
    q: z.string().trim().min(2).max(80).optional(),
    ...page,
  })
  .strict();
export type ListUpdatesQuery = z.infer<typeof listUpdatesQuery>;

export const adminUpdatesQuery = z
  .object({
    status: z.enum(UPDATE_STATUSES).optional(),
    sourceType: z.enum(SOURCE_TYPES).optional(),
    ...page,
  })
  .strict();
export type AdminUpdatesQuery = z.infer<typeof adminUpdatesQuery>;

// --- Module 20c: news review ---------------------------------------------------------------------

export const approveBody = exactObject({
  /** Change the guessed category while approving. */
  category: z.enum(UPDATE_CATEGORIES).optional(),
});
export type ApproveBody = z.infer<typeof approveBody>;

const rejectReason = optionalLine(200, 'Reason').optional();
export const rejectBody = exactObject({ reason: rejectReason });
export type RejectBody = z.infer<typeof rejectBody>;

const ids = z
  .array(z.string().uuid())
  .min(1)
  .max(100)
  .refine((v) => new Set(v).size === v.length, { message: 'The same id is listed twice.' });
export const approveBulkBody = exactObject({ ids, category: z.enum(UPDATE_CATEGORIES).optional() });
export type ApproveBulkBody = z.infer<typeof approveBulkBody>;
export const rejectBulkBody = exactObject({ ids, reason: rejectReason });
export type RejectBulkBody = z.infer<typeof rejectBulkBody>;

export const bookmarkBody = exactObject({
  targetType: z.enum(BOOKMARK_TARGETS),
  targetId: z.string().uuid(),
});
export type BookmarkBody = z.infer<typeof bookmarkBody>;
export const bookmarksQuery = z
  .object({ targetType: z.enum(BOOKMARK_TARGETS).optional(), ...page })
  .strict();
export type BookmarksQuery = z.infer<typeof bookmarksQuery>;

const COVER_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** legal_update: a PDF ≤ 20 MB. blog_cover (Module 20d): JPEG / PNG / WebP ≤ 5 MB. */
export const adminUploadBody = exactObject({
  purpose: z.enum(['legal_update', 'blog_cover']),
  mime: z.enum(['application/pdf', ...COVER_MIMES]),
  sizeBytes: z
    .number()
    .int()
    .min(1)
    .max(20 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/, 'Lower-case hex SHA-256.'),
}).superRefine((b, ctx) => {
  const cover = b.purpose === 'blog_cover';
  if (cover !== (COVER_MIMES as readonly string[]).includes(b.mime)) {
    ctx.addIssue({
      code: 'custom',
      path: ['mime'],
      message: cover ? 'A cover must be JPEG, PNG or WebP.' : 'Only PDF files are allowed.',
    });
  }
  if (cover && b.sizeBytes > 5 * 1024 * 1024) {
    ctx.addIssue({ code: 'custom', path: ['sizeBytes'], message: 'The limit is 5 MB.' });
  }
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
  sourceType: z.enum(SOURCE_TYPES),
  /** The publisher's name (same as source). */
  publisher: z.string(),
  /** News: the article on the publisher's site ("Read on <publisher>"). Editorial: its source link. */
  originalUrl: z.string().nullable(),
  /**
   * News: a link to the publisher's image (never copied); null when images are off.
   * Blogs: the cover's signed link (same as coverImage.url); null without a cover.
   */
  imageUrl: z.string().nullable(),
  /** News: "Powered by NewsData.io" (show it small). Editorial: null. */
  attribution: z.string().nullable(),
  /** Blogs (editorial): the admin who wrote it. News: null. */
  author: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  /** Blogs: the cover image, a short-lived signed link (also in imageUrl). News: null. */
  coverImage: z
    .object({
      fileId: z.string().uuid(),
      url: z.string(),
      expiresAt: instant,
      mime: z.string(),
    })
    .nullable(),
});
export type UpdateCard = z.infer<typeof updateCard>;

export const updateDetail = updateCard.extend({
  /** null for news: there is no body, only the link. */
  bodyMd: z.string().nullable(),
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
  /** News review (Module 20c). */
  matchedSearch: z.string().nullable(),
  importedAt: instant.nullable(),
  reviewedAt: instant.nullable(),
  rejectReason: z.string().nullable(),
  /** News: the complete article body (plain text, paragraphs split by a blank line); null when the item has none. */
  content: z.string().nullable(),
  bodyAvailable: z.boolean(),
  /** Module 20d-2, SEO (blogs; admin only, not in the app). null / [] for news. */
  metaTitle: z.string().nullable(),
  metaDescription: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  metaLinks: z.array(z.object({ label: z.string(), url: z.string() })),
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

export const bulkResult = z.object({
  done: z.array(z.string().uuid()),
  skipped: z.array(
    z.object({ id: z.string().uuid(), reason: z.enum(['not_found', 'not_pending']) }),
  ),
});
export type BulkResult = z.infer<typeof bulkResult>;

export const uploadTicket = z.object({
  fileId: z.string().uuid(),
  uploadUrl: z.string(),
  method: z.literal('PUT'),
  headers: z.record(z.string()),
  expiresAt: instant,
});

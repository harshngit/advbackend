import { z } from 'zod';
import { FEED } from '../../config/feed.js';
import { exactObject } from '../../lib/exactObject.js';
import { plainTextField, requiredText } from '../../lib/plainText.js';

/** Module 18b: network feed (plans/18-feed-proxy.md, FINAL DECISIONS). */
export const FEED_TABS = ['for_you', 'following', 'district_court'] as const;
export const FEED_REPORT_REASONS = [
  'spam',
  'abuse',
  'harassment',
  'misinformation',
  'solicitation',
  'other',
] as const;

const tag = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^#?[\p{L}\p{N}_-]{1,30}$/u, 'Tags: letters, digits, - or _, up to 30 characters.')
  .transform((t) => t.replace(/^#/, ''));

export const createPostBody = exactObject({
  body: plainTextField(FEED.bodyMax, 'Post').optional(),
  tags: z.array(tag).max(FEED.tagsMax).default([]),
  /** Finished uploads of mine with purpose post_media (images; videos need Premium). */
  mediaFileIds: z.array(z.string().uuid()).max(FEED.mediaMax).default([]),
  /** Old Premium video flag (403 PREMIUM_REQUIRED without Premium). New apps use videoFileId. */
  isVideo: z.boolean().default(false),
  /**
   * Module 18d: one finished upload of mine with purpose feed_video (plan: videoPostsPerMonth, else
   * 402 PLAN_LIMIT_REACHED). Needs thumbnailFileId; not together with mediaFileIds.
   */
  videoFileId: z.string().uuid().optional(),
  /** The video's still image: purpose feed_video_thumb. Required with videoFileId. */
  thumbnailFileId: z.string().uuid().optional(),
  /** Needed once (and again after the guidelines change): 422 GUIDELINES_NOT_ACCEPTED. */
  guidelinesAccepted: z.boolean().optional(),
});
export type CreatePostBody = z.infer<typeof createPostBody>;

const page = {
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};
export const feedQuery = z
  .object({
    tab: z.enum(FEED_TABS).default('for_you'),
    tag: tag.optional(),
    ...page,
  })
  .strict();
export type FeedQuery = z.infer<typeof feedQuery>;
export const pageQuery = z.object(page).strict();
export type PageQuery = z.infer<typeof pageQuery>;

export const idParams = z.object({ id: z.string().uuid() });

export const createCommentBody = exactObject({
  body: requiredText(FEED.commentMax, 'Comment'),
});
export type CreateCommentBody = z.infer<typeof createCommentBody>;

export const reportBody = exactObject({
  reason: z.enum(FEED_REPORT_REASONS),
  note: plainTextField(500, 'Note').optional(),
});
export type ReportBody = z.infer<typeof reportBody>;

export const authorSchema = z.object({
  id: z.string().uuid(),
  name: z.string().nullable(),
  photoUrl: z.string().nullable(),
  verified: z.boolean(),
  enrolmentYear: z.number().int().nullable(),
  primaryCourt: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
});
export type Author = z.infer<typeof authorSchema>;

const media = z.object({
  fileId: z.string().uuid(),
  url: z.string().nullable().describe('Short-lived link; null if the file is not available.'),
  expiresAt: z.string().datetime().nullable(),
  mime: z.string().nullable(),
});

const video = z.object({
  fileId: z.string().uuid(),
  url: z.string().nullable().describe('Short-lived link (play / download); null if not available.'),
  expiresAt: z.string().datetime().nullable(),
  mime: z.string().nullable(),
  durationSec: z.number().int().nullable(),
  thumbnail: media,
});

export const postSchema = z.object({
  id: z.string().uuid(),
  author: authorSchema,
  body: z.string().nullable(),
  tags: z.array(z.string()),
  media: z.array(media).describe('Photos. Empty for a video post (see video).'),
  video: video.nullable().describe('Module 18d: the video of a video post, else null.'),
  likeCount: z.number().int(),
  commentCount: z.number().int(),
  likedByMe: z.boolean(),
  savedByMe: z.boolean(),
  mine: z.boolean(),
  /** Author only: hidden by reports until a moderator decides ("Under review"). */
  underReview: z.boolean(),
  createdAt: z.string().datetime(),
});
export type PostItem = z.infer<typeof postSchema>;

export const commentSchema = z.object({
  id: z.string().uuid(),
  postId: z.string().uuid(),
  author: authorSchema,
  body: z.string(),
  mine: z.boolean(),
  /** I can delete it (my comment, or a comment on my post). */
  canDelete: z.boolean(),
  underReview: z.boolean(),
  createdAt: z.string().datetime(),
});
export type CommentItem = z.infer<typeof commentSchema>;

export const personSchema = authorSchema.extend({ at: z.string().datetime() });
export type PersonItem = z.infer<typeof personSchema>;

export const guidelinesSchema = z.object({
  version: z.string(),
  text: z.string(),
  /** The version I accepted; null = never (the first post needs guidelinesAccepted). */
  acceptedVersion: z.string().nullable(),
});

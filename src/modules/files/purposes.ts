import { env } from '../../config/env.js';
import type { UserRole } from '../../lib/jwt.js';
import type { StorageArea } from '../../lib/storage.js';

/**
 * Upload rules per file purpose: the ONE place to change allowed types, sizes and who may upload.
 * (Approved for Module 2; spec-v1 §2: 25 MB a file, 100 MB for video with Premium.)
 */

const MB = 1024 * 1024;

const IMAGES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'] as const;
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const VIDEOS = ['video/mp4', 'video/quicktime'] as const;
const VOICE = ['audio/mp4', 'audio/m4a', 'audio/aac', 'audio/mpeg'] as const;

export interface MimeRule {
  maxBytes: number;
  /** Only Premium accounts may upload this type (403 PREMIUM_REQUIRED otherwise). */
  premium?: boolean;
}

export interface PurposeRule {
  /** Allowed MIME types and their size limits. */
  mimes: Record<string, MimeRule>;
  /** Roles that may upload; 'system' purposes are created by the server only (403 for users). */
  uploaders: UserRole[] | 'any' | 'system';
  /** Counts toward the user's storage quota (5 GB, 50 GB with Premium). */
  countsTowardQuota: boolean;
  /** `durationSec` must be sent, 1..maxDurationSec. */
  maxDurationSec?: number;
  /** `durationSec` may be sent (any length), or left out. */
  durationOptional?: boolean;
  bucket: StorageArea;
  /** Any signed-in user may download it (e.g. profile photos); otherwise owner only for now. */
  readableByAnyUser?: boolean;
  /** Images: EXIF / XMP / text metadata (GPS, device) is blanked while the upload is received. */
  stripMetadata?: boolean;
}

const each = (types: readonly string[], rule: MimeRule): Record<string, MimeRule> =>
  Object.fromEntries(types.map((t) => [t, rule]));

const generalFiles = each([...IMAGES, PDF, DOCX], { maxBytes: 25 * MB });

export const PURPOSES = {
  /** Module 20a: PDFs of legal updates, uploaded by admins only (/v1/admin/files/uploads). */
  legal_update: {
    mimes: { [PDF]: { maxBytes: 20 * MB } },
    uploaders: 'system',
    countsTowardQuota: false,
    bucket: 'main',
  },
  /** Module 20d: a blog's cover image, uploaded by admins only (/v1/admin/files/uploads). */
  blog_cover: {
    mimes: each(['image/jpeg', 'image/png', 'image/webp'], { maxBytes: 5 * MB }),
    uploaders: 'system',
    countsTowardQuota: false,
    bucket: 'main',
  },
  /**
   * Module 17-2: a certified court order PDF, written by the server only (paid once, shared by
   * every linked advocate; served by GET /v1/court/orders/:id/pdf, never by /v1/files/:id/url).
   */
  court_order: {
    mimes: { [PDF]: { maxBytes: 25 * MB } },
    uploaders: 'system',
    countsTowardQuota: false,
    bucket: 'main',
  },
  /** Module 17-9: an FIR PDF true copy, written by the server only (bought once, shared). */
  fir_pdf: {
    mimes: { [PDF]: { maxBytes: 25 * MB } },
    uploaders: 'system',
    countsTowardQuota: false,
    bucket: 'main',
  },
  /** Module 16c: a group chat's photo; read by the group's members (files/access.ts). */
  chat_group_photo: {
    mimes: each(IMAGES, { maxBytes: 5 * MB }),
    uploaders: ['advocate'],
    countsTowardQuota: false,
    bucket: 'main',
  },
  avatar: {
    mimes: each(IMAGES, { maxBytes: 5 * MB }),
    uploaders: 'any',
    countsTowardQuota: false,
    bucket: 'main',
    readableByAnyUser: true,
  },
  verification: {
    mimes: each([...IMAGES.filter((t) => t !== 'image/webp'), PDF], { maxBytes: 10 * MB }),
    uploaders: ['advocate'],
    countsTowardQuota: false,
    bucket: 'verification',
  },
  resume: {
    mimes: each([PDF, DOCX], { maxBytes: 10 * MB }),
    uploaders: ['advocate'],
    countsTowardQuota: true,
    bucket: 'main',
  },
  document: {
    mimes: generalFiles,
    uploaders: ['advocate'],
    countsTowardQuota: true,
    bucket: 'main',
  },
  chat: {
    mimes: generalFiles,
    uploaders: 'any',
    countsTowardQuota: true,
    bucket: 'main',
  },
  broadcast: {
    mimes: generalFiles,
    uploaders: ['advocate'],
    countsTowardQuota: true,
    bucket: 'main',
  },
  post_media: {
    mimes: {
      ...each(IMAGES, { maxBytes: 25 * MB }),
      ...each(VIDEOS, { maxBytes: 100 * MB, premium: true }),
    },
    uploaders: ['advocate'],
    countsTowardQuota: true,
    bucket: 'main',
  },
  /**
   * Module 18d: a feed video (plan-controlled: videoPostsPerMonth). mp4 only (H.264/AAC, compressed
   * by the app; no server transcoding), 50 MB, 60 s. Refused while the disk is low (files.service).
   */
  feed_video: {
    mimes: { 'video/mp4': { maxBytes: 50 * MB } },
    uploaders: ['advocate'],
    countsTowardQuota: true,
    maxDurationSec: 60,
    bucket: 'main',
  },
  /** Module 18d: the required still image of a feed video. */
  feed_video_thumb: {
    mimes: each(['image/jpeg', 'image/png', 'image/webp'], { maxBytes: 5 * MB }),
    uploaders: ['advocate'],
    countsTowardQuota: true,
    bucket: 'main',
  },
  note_voice: {
    mimes: each(VOICE, { maxBytes: 15 * MB }),
    uploaders: ['advocate'],
    countsTowardQuota: true,
    maxDurationSec: 600,
    bucket: 'main',
  },
  /**
   * The SOS message's audio note (60 s, 2 MB). Encrypted at rest like verification documents; only
   * the requester and accepted responders get a (5 min) link. Not counted in storage.
   */
  sos_audio: {
    mimes: each(['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/ogg', 'audio/mpeg'], {
      maxBytes: env.SOS_AUDIO_MAX_MB * MB,
    }),
    uploaders: ['client', 'advocate'],
    countsTowardQuota: false,
    // No time limit (SOS_AUDIO_MAX_MB caps the size).
    durationOptional: true,
    bucket: 'verification',
  },
  /**
   * The SOS message photos (up to 5 per SOS) and video (1, + its still image). Encrypted at rest;
   * only the requester and accepted responders get a (5 min) link. Not counted in storage. Photo
   * metadata (GPS, device) is blanked on upload; videos are stored as sent (no processing).
   */
  sos_image: {
    mimes: each(IMAGES, { maxBytes: 15 * MB }),
    uploaders: ['client', 'advocate'],
    countsTowardQuota: false,
    stripMetadata: true,
    bucket: 'verification',
  },
  sos_video: {
    mimes: each([...VIDEOS, 'video/3gpp'], { maxBytes: env.SOS_VIDEO_MAX_MB * MB }),
    uploaders: ['client', 'advocate'],
    countsTowardQuota: false,
    // No time limit (SOS_VIDEO_MAX_MB caps the size).
    durationOptional: true,
    bucket: 'verification',
  },
  sos_video_thumb: {
    mimes: each(['image/jpeg', 'image/png', 'image/webp'], { maxBytes: 5 * MB }),
    uploaders: ['client', 'advocate'],
    countsTowardQuota: false,
    stripMetadata: true,
    bucket: 'verification',
  },
  /** Voice messages in a chat (Module 16): clients send them too. */
  chat_voice: {
    mimes: each(VOICE, { maxBytes: 15 * MB }),
    uploaders: 'any',
    countsTowardQuota: true,
    maxDurationSec: 600,
    bucket: 'main',
  },
  report: { mimes: {}, uploaders: 'system', countsTowardQuota: false, bucket: 'main' },
  act: { mimes: {}, uploaders: 'system', countsTowardQuota: false, bucket: 'main' },
  // Copy of the verified enrolment photo, made by the server on approval (Module 4). Shown only on
  // the public Digital ID verify page; never uploaded by the app, not counted in storage.
  public_photo: { mimes: {}, uploaders: 'system', countsTowardQuota: false, bucket: 'main' },
} as const satisfies Record<string, PurposeRule>;

export type FilePurpose = keyof typeof PURPOSES;
export const FILE_PURPOSES = Object.keys(PURPOSES) as [FilePurpose, ...FilePurpose[]];

export function purposeRule(purpose: FilePurpose): PurposeRule {
  return PURPOSES[purpose];
}

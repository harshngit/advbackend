import { db } from '../../db/kysely.js';
import { decrypt } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import * as storage from '../../lib/storage.js';
import * as filesRepo from '../files/files.repo.js';

/** What the SOS message looks like to each viewer (see sos.message.ts). No SOS imports: core uses it. */

export interface MessageColumns {
  message_text_enc: string | null;
  message_audio_file_id: string | null;
  message_image_file_ids: string[];
  message_video_file_id: string | null;
  message_video_thumb_file_id: string | null;
  message_updated_at: Date | null;
}

export const NO_MESSAGE: MessageColumns = {
  message_text_enc: null,
  message_audio_file_id: null,
  message_image_file_ids: [],
  message_video_file_id: null,
  message_video_thumb_file_id: null,
  message_updated_at: null,
};

const LINK_TTL_SEC = 300;

/** Text / audio only (as before); photos and video are in imageCount / hasVideo. */
export type MessageType = 'text' | 'audio' | 'both' | null;

/** Safe for everyone who may know an SOS exists: only which parts there are, never content. */
export function messageMeta(i: MessageColumns): {
  hasMessage: boolean;
  messageType: MessageType;
  imageCount: number;
  hasVideo: boolean;
} {
  const text = i.message_text_enc !== null;
  const audio = i.message_audio_file_id !== null;
  const imageCount = i.message_image_file_ids?.length ?? 0;
  const hasVideo = i.message_video_file_id !== null;
  return {
    hasMessage: text || audio || imageCount > 0 || hasVideo,
    messageType: text && audio ? 'both' : text ? 'text' : audio ? 'audio' : null,
    imageCount,
    hasVideo,
  };
}

function textOf(i: MessageColumns & { id: string }): string | null {
  if (!i.message_text_enc) return null;
  try {
    return decrypt(i.message_text_enc);
  } catch (err) {
    logger.error({ err, incidentId: i.id }, 'sos message could not be decrypted');
    return null;
  }
}

/** A 5-minute link to an uploaded file, or null when it is gone / not finished. */
async function link(fileId: string | null) {
  if (!fileId) return null;
  const file = await filesRepo.findLiveFile(db, fileId);
  if (!file || file.upload_status !== 'uploaded') return null;
  const signed = storage.downloadUrl(storage.toStoredFile(file), { ttlSec: LINK_TTL_SEC });
  return { file, url: signed.url, expiresAt: signed.expiresAt.toISOString() };
}

/**
 * The full message: text, audio, photos and video, each with a 5-minute link (ask again with
 * GET /v1/sos/{id}/message for fresh links). Only for the requester and accepted responders.
 */
export async function messageView(i: MessageColumns & { id: string }) {
  const a = await link(i.message_audio_file_id);
  const images = [];
  for (const id of i.message_image_file_ids ?? []) {
    const l = await link(id);
    if (l) images.push({ fileId: id, url: l.url, expiresAt: l.expiresAt, mime: l.file.mime });
  }
  const v = await link(i.message_video_file_id);
  const t = v ? await link(i.message_video_thumb_file_id) : null;
  return {
    ...messageMeta(i),
    text: textOf(i),
    audio: a
      ? {
          url: a.url,
          expiresAt: a.expiresAt,
          mime: a.file.mime,
          durationSec: a.file.duration_sec ?? null,
        }
      : null,
    images,
    video: v
      ? {
          fileId: v.file.id,
          url: v.url,
          expiresAt: v.expiresAt,
          mime: v.file.mime,
          sizeBytes: Number(v.file.size_bytes),
          durationSec: v.file.duration_sec ?? null,
          thumbnail: t ? { url: t.url, expiresAt: t.expiresAt, mime: t.file.mime } : null,
        }
      : null,
    updatedAt: i.message_updated_at ? i.message_updated_at.toISOString() : null,
  };
}
export type SosMessageView = Awaited<ReturnType<typeof messageView>>;

import { db } from '../../db/kysely.js';
import { decrypt } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import * as storage from '../../lib/storage.js';
import * as filesRepo from '../files/files.repo.js';

/** What the SOS message looks like to each viewer (see sos.message.ts). No SOS imports: core uses it. */

interface MessageColumns {
  message_text_enc: string | null;
  message_audio_file_id: string | null;
  message_updated_at: Date | null;
}

const AUDIO_LINK_TTL_SEC = 300;

export type MessageType = 'text' | 'audio' | 'both' | null;

export function messageMeta(i: MessageColumns): { hasMessage: boolean; messageType: MessageType } {
  const text = i.message_text_enc !== null;
  const audio = i.message_audio_file_id !== null;
  return {
    hasMessage: text || audio,
    messageType: text && audio ? 'both' : text ? 'text' : audio ? 'audio' : null,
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

/** The full message (text + a 5-minute audio link). Only for the requester and accepted responders. */
export async function messageView(i: MessageColumns & { id: string }) {
  let audio = null;
  if (i.message_audio_file_id) {
    const file = await filesRepo.findLiveFile(db, i.message_audio_file_id);
    if (file && file.upload_status === 'uploaded') {
      const signed = storage.downloadUrl(storage.toStoredFile(file), {
        ttlSec: AUDIO_LINK_TTL_SEC,
      });
      audio = {
        url: signed.url,
        expiresAt: signed.expiresAt.toISOString(),
        mime: file.mime,
        durationSec: file.duration_sec ?? null,
      };
    }
  }
  return {
    ...messageMeta(i),
    text: textOf(i),
    audio,
    updatedAt: i.message_updated_at ? i.message_updated_at.toISOString() : null,
  };
}
export type SosMessageView = Awaited<ReturnType<typeof messageView>>;

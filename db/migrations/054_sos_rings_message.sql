-- SOS: search rings 1..7 km (were bands 2 / 5 / 10 km) and one SOS message (text and/or audio).
-- Additive, safe to run twice.

-- 1) Rings: allow 1..10 km (old incidents keep 2 / 5 / 10).
ALTER TABLE sos_incidents DROP CONSTRAINT IF EXISTS sos_incidents_current_band_km_check;
ALTER TABLE sos_responders DROP CONSTRAINT IF EXISTS sos_responders_band_km_check;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sos_incidents_ring_km_check') THEN
    ALTER TABLE sos_incidents ADD CONSTRAINT sos_incidents_ring_km_check
      CHECK (current_band_km BETWEEN 1 AND 10);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sos_responders_ring_km_check') THEN
    ALTER TABLE sos_responders ADD CONSTRAINT sos_responders_ring_km_check
      CHECK (band_km BETWEEN 1 AND 10);
  END IF;
END $$;

-- 2) The SOS message: text encrypted like the note (AES-256-GCM), audio as an encrypted file.
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS message_text_enc text;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS message_audio_file_id uuid
  REFERENCES files(id) ON DELETE SET NULL;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS message_updated_at timestamptz;
CREATE INDEX IF NOT EXISTS sos_incidents_message_audio_idx
  ON sos_incidents (message_audio_file_id) WHERE message_audio_file_id IS NOT NULL;

-- 3) New upload purpose sos_audio.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%sos_audio%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update', 'chat_group_photo',
       'feed_video', 'feed_video_thumb', 'blog_cover', 'court_order', 'fir_pdf', 'sos_audio'));
  END IF;
END $$;

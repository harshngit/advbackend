-- SOS message: photos (up to 5) and one video (+ its thumbnail), next to the text + audio.
-- Additive, safe to run twice.

-- 1) The message's photos (in order) and video. Files are encrypted at rest (verification area).
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS message_image_file_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS message_video_file_id uuid
  REFERENCES files(id) ON DELETE SET NULL;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS message_video_thumb_file_id uuid
  REFERENCES files(id) ON DELETE SET NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sos_incidents_message_images_max') THEN
    ALTER TABLE sos_incidents ADD CONSTRAINT sos_incidents_message_images_max
      CHECK (cardinality(message_image_file_ids) <= 5);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS sos_incidents_message_images_idx
  ON sos_incidents USING gin (message_image_file_ids) WHERE cardinality(message_image_file_ids) > 0;
CREATE INDEX IF NOT EXISTS sos_incidents_message_video_idx
  ON sos_incidents (message_video_file_id) WHERE message_video_file_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sos_incidents_message_video_thumb_idx
  ON sos_incidents (message_video_thumb_file_id) WHERE message_video_thumb_file_id IS NOT NULL;

-- 2) New upload purposes sos_image, sos_video, sos_video_thumb.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%sos_video_thumb%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update', 'chat_group_photo',
       'feed_video', 'feed_video_thumb', 'blog_cover', 'court_order', 'fir_pdf', 'sos_audio',
       'sos_image', 'sos_video', 'sos_video_thumb'));
  END IF;
END $$;

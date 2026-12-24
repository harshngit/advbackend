-- Module 20d: admin blogs (editorial updates) get one cover image. Additive, safe to run twice.

ALTER TABLE legal_updates
  ADD COLUMN IF NOT EXISTS cover_file_id uuid REFERENCES files(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%blog_cover%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update', 'chat_group_photo',
       'feed_video', 'feed_video_thumb', 'blog_cover'));
  END IF;
END $$;

-- An admin's own blogs in the admin list.
CREATE INDEX IF NOT EXISTS legal_updates_author_idx
  ON legal_updates (created_by, created_at DESC) WHERE source_type = 'editorial';

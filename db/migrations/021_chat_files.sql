-- =============================================================================
-- Module 16b: chat files, voice, location, reports (plans/16-chat.md).
-- Additive only and safe to run twice.
--   1. files.purpose 'chat_voice' (voice messages; same rules as note_voice, any user).
--   2. reports: what was reported, kept (encrypted) until the report is resolved, so editing or
--      deleting the message, or deleting the account, does not remove it from the review.
--   3. messages by file, for "may this member open this file".
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%chat_voice%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice'));
  END IF;
END $$;

ALTER TABLE reports
  ADD COLUMN IF NOT EXISTS evidence_body    text,
  ADD COLUMN IF NOT EXISTS evidence_file_id uuid REFERENCES files(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS reports_target_idx ON reports (target_type, target_id);
CREATE INDEX IF NOT EXISTS reports_evidence_file_idx ON reports (evidence_file_id)
  WHERE evidence_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_file_idx ON messages (file_id) WHERE file_id IS NOT NULL;

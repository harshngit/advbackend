-- Module 16c: advocate group chats (plans/16-chat.md, decided 18 Dec). Additive, safe to run twice.
-- chat_threads already has kind 'group' + title; chat_members already has role owner/admin/member.

ALTER TABLE chat_threads
  ADD COLUMN IF NOT EXISTS description   text,
  ADD COLUMN IF NOT EXISTS photo_file_id uuid REFERENCES files(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_threads_group_text') THEN
    ALTER TABLE chat_threads ADD CONSTRAINT chat_threads_group_text CHECK (
      (title IS NULL OR char_length(title) <= 80)
      AND (description IS NULL OR char_length(description) <= 500)) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS chat_threads_group_photo_idx ON chat_threads (photo_file_id)
  WHERE photo_file_id IS NOT NULL;
-- The 5-a-day create limit.
CREATE INDEX IF NOT EXISTS chat_threads_groups_by_creator_idx ON chat_threads (created_by, created_at)
  WHERE kind = 'group';
-- Members of a thread by join time (ownership passes to the oldest admin, else the oldest member).
CREATE INDEX IF NOT EXISTS chat_members_thread_joined_idx ON chat_members (thread_id, joined_at);

-- files.purpose: add 'chat_group_photo', keeping every value there now (026 added legal_update).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%chat_group_photo%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update', 'chat_group_photo'));
  END IF;
END $$;

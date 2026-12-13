-- =============================================================================
-- Module 2 (file uploads): voice notes for "My notes" (spec-v2 §6.2).
--   * new purpose `note_voice` (audio, max 10 min)
--   * files.duration_sec: length reported by the app for audio uploads (1-600 s for note_voice)
-- =============================================================================

ALTER TABLE files DROP CONSTRAINT files_purpose_check;
ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
  ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat', 'act',
   'note_voice'));

ALTER TABLE files ADD COLUMN duration_sec integer CHECK (duration_sec IS NULL OR duration_sec > 0);

-- The cleanup job scans for stale pending uploads and soft-deleted files.
CREATE INDEX files_cleanup_pending_idx ON files (created_at) WHERE upload_status = 'pending';
CREATE INDEX files_cleanup_deleted_idx ON files (deleted_at) WHERE deleted_at IS NOT NULL;

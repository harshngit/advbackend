-- =============================================================================
-- Module 18d: video posts (plans/18d-video-posts.md). Additive only and safe to run twice.
-- =============================================================================

-- The advocate Free plan(s): video posts off until the admin sets a value. Only when unset.
UPDATE plans
   SET entitlements = entitlements || '{"videoPostsPerMonth": 0}'::jsonb,
       updated_at = now()
 WHERE is_free
   AND audience = 'advocate'
   AND NOT (entitlements ? 'videoPostsPerMonth');

-- files.purpose: add 'feed_video' and 'feed_video_thumb', keeping every value there now (027).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%feed_video_thumb%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update', 'chat_group_photo',
       'feed_video', 'feed_video_thumb'));
  END IF;
END $$;

-- Monthly count of a user's video posts.
CREATE INDEX IF NOT EXISTS posts_author_video_idx ON posts (author_id, created_at) WHERE is_video;

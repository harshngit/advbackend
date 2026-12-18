-- Module 18b: network feed (posts, comments, likes, saves, moderation). Additive, safe to run twice.
-- Tables posts / post_comments / post_likes / post_saves exist since 001.

ALTER TABLE advocate_profiles ADD COLUMN IF NOT EXISTS feed_guidelines_version text;
ALTER TABLE advocate_profiles ADD COLUMN IF NOT EXISTS feed_guidelines_accepted_at timestamptz;

ALTER TABLE posts ADD COLUMN IF NOT EXISTS hidden_at timestamptz;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS removed_at timestamptz;
ALTER TABLE post_comments ADD COLUMN IF NOT EXISTS hidden_at timestamptz;
ALTER TABLE post_comments ADD COLUMN IF NOT EXISTS removed_at timestamptz;

CREATE INDEX IF NOT EXISTS posts_feed_idx ON posts (created_at DESC, id DESC)
  WHERE status = 'published' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS post_comments_author_idx ON post_comments (author_id);
CREATE INDEX IF NOT EXISTS post_likes_post_idx ON post_likes (post_id, created_at DESC);

-- Reports on posts / comments are already allowed by the reports target CHECK (001).

-- Likes / comments / follows / connection requests, sent as one push per type per user per hour.
CREATE TABLE IF NOT EXISTS network_digest_items (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        text NOT NULL,
  actor_id    uuid REFERENCES users(id) ON DELETE CASCADE,
  post_id     uuid REFERENCES posts(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX IF NOT EXISTS network_digest_unsent_idx ON network_digest_items (user_id, type)
  WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS network_digest_sent_idx ON network_digest_items (sent_at)
  WHERE sent_at IS NOT NULL;

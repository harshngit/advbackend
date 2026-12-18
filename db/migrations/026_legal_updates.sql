-- =============================================================================
-- Module 20a: legal updates (drafts, versions, an optional PDF), bookmarks, update push
-- (plans/20-library.md, reduced scope of 17 Dec). Additive only and safe to run twice.
-- =============================================================================

ALTER TABLE legal_updates
  ADD COLUMN IF NOT EXISTS source_url  text,
  ADD COLUMN IF NOT EXISTS file_id     uuid REFERENCES files(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS version     integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS created_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS notify      boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS notified_at timestamptz;          -- updates.new handled once

CREATE INDEX IF NOT EXISTS legal_updates_feed_idx
  ON legal_updates (published_at DESC, id DESC) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS legal_updates_title_trgm
  ON legal_updates USING gin (title gin_trgm_ops);

-- The previous content of each edit, so a wrong edit can be read and put back.
CREATE TABLE IF NOT EXISTS library_revisions (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  target_type  text NOT NULL CHECK (target_type IN ('legal_update')),
  target_id    uuid NOT NULL,
  version      integer NOT NULL,
  snapshot     jsonb NOT NULL,
  admin_id     uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (target_type, target_id, version)
);

-- files.purpose: add 'legal_update' (admin PDFs), keeping every value there now (021 added chat_voice).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%legal_update%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS bookmarks_user_idx ON bookmarks (user_id, created_at DESC, id DESC);

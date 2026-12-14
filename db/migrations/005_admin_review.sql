-- =============================================================================
-- Module 4: admin login (password + TOTP), verification review, Digital ID.
-- Additive only.
--   * admin_users: lockout counters, MFA flag, token version (sessions end when bumped).
--   * admin_sessions: rotating refresh tokens for the admin API (separate from app sessions).
--   * idempotency_keys: also used by admin routes → `scope` column ('user' | 'admin'); the FK to
--     users is dropped because admin ids live in admin_users. Rows expire after 24 h anyway.
--   * files.purpose 'public_photo': the verified photo copied for the public verify page.
--   * digital_ids.photo_file_id: that public photo.
--   * verification_submissions.documents_purged_at: set by the 180-day retention job.
-- =============================================================================

ALTER TABLE admin_users
  ADD COLUMN failed_logins  integer NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  ADD COLUMN locked_until   timestamptz,
  ADD COLUMN mfa_enabled_at timestamptz,
  ADD COLUMN token_version  integer NOT NULL DEFAULT 0 CHECK (token_version >= 0);

CREATE TABLE admin_sessions (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  admin_id      uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  refresh_hash  text NOT NULL,
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,                -- absolute end (8 h after login)
  revoked_at    timestamptz,
  revoke_reason text
);
CREATE INDEX admin_sessions_admin_idx ON admin_sessions (admin_id) WHERE revoked_at IS NULL;

ALTER TABLE idempotency_keys DROP CONSTRAINT IF EXISTS idempotency_keys_user_id_fkey;
ALTER TABLE idempotency_keys ADD COLUMN scope text NOT NULL DEFAULT 'user'
  CHECK (scope IN ('user', 'admin'));
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_pkey;
ALTER TABLE idempotency_keys ADD PRIMARY KEY (scope, user_id, key);

ALTER TABLE files DROP CONSTRAINT files_purpose_check;
ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
  ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat', 'act',
   'note_voice', 'public_photo'));

ALTER TABLE digital_ids ADD COLUMN photo_file_id uuid REFERENCES files(id) ON DELETE SET NULL;

ALTER TABLE verification_submissions ADD COLUMN documents_purged_at timestamptz;
CREATE INDEX verification_submissions_retention_idx ON verification_submissions (reviewed_at)
  WHERE status IN ('approved', 'rejected') AND documents_purged_at IS NULL;

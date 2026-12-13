-- =============================================================================
-- Module 2b (files on the server's disk): app-level encryption bookkeeping.
--   * files.encryption_key_version: key used for an app-encrypted file (verification
--     documents); NULL = not encrypted.
--   * files.encrypted now means "encrypted by the app" and defaults to false.
--   * files.bucket holds the storage area: 'main' or 'verification' (no schema change needed).
-- Additive: no data is removed. Production has no file rows (uploads always answered 503 before
-- this module), so no data migration of bucket values is needed.
-- =============================================================================

-- Every statement is safe to run again.

ALTER TABLE files ADD COLUMN IF NOT EXISTS encryption_key_version smallint
  CHECK (encryption_key_version IS NULL OR encryption_key_version > 0);
ALTER TABLE files ALTER COLUMN encrypted SET DEFAULT false;
UPDATE files SET encrypted = false WHERE encrypted AND encryption_key_version IS NULL;
ALTER TABLE files DROP CONSTRAINT IF EXISTS files_encryption_key_check;
ALTER TABLE files ADD CONSTRAINT files_encryption_key_check
  CHECK (NOT encrypted OR encryption_key_version IS NOT NULL);

-- Test accounts (QA on production): created only by the server script `test-account-create`,
-- never through the API. They are matched only with other test accounts (src/lib/blocks.ts),
-- get no starting credits, and admins can filter by the flag. Additive; safe to run twice.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_test_account boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS users_test_account_idx ON users (id) WHERE is_test_account;

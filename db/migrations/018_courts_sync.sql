-- =============================================================================
-- Courts framework: court-structure sync (eCourtsIndia / CSV), court requests, search at scale
-- (plans/05-courts.md, decided 17 Dec). Additive only and safe to run twice: the existing courts keep
-- their id, name and every value; nothing here changes what an enrolment, profile or case points at.
--
-- One court complex (or High Court bench) of the source = one row in courts. Judges and
-- courtrooms are not stored. A High Court's main row has no complex code.
-- =============================================================================

ALTER TABLE courts
  -- Who created the row: manual (seed / admin / CSV import) or a sync source.
  ADD COLUMN IF NOT EXISTS source                 text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS external_state_code    text,
  ADD COLUMN IF NOT EXISTS external_district_code text,
  ADD COLUMN IF NOT EXISTS external_complex_code  text,
  ADD COLUMN IF NOT EXISTS external_court_code    text,
  -- The complex name exactly as the source writes it (name is the cleaned, unique display name).
  ADD COLUMN IF NOT EXISTS complex_name           text,
  ADD COLUMN IF NOT EXISTS taluka                 text,
  ADD COLUMN IF NOT EXISTS last_synced_at         timestamptz,
  -- Syncs in a row that did not list this court; it is deactivated at 2, never deleted.
  ADD COLUMN IF NOT EXISTS sync_misses            smallint NOT NULL DEFAULT 0,
  -- true = switched off by the sync (so the sync may switch it on again), not by an admin.
  ADD COLUMN IF NOT EXISTS deactivated_by_sync    boolean NOT NULL DEFAULT false,
  -- Columns an admin set by hand: the sync never writes them.
  ADD COLUMN IF NOT EXISTS admin_locked_fields    text[] NOT NULL DEFAULT '{}';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courts_source_check') THEN
    ALTER TABLE courts ADD CONSTRAINT courts_source_check
      CHECK (source IN ('manual', 'ecourtsindia', 'csv'));
  END IF;
END $$;

-- Civil courts get their own kinds (most subordinate courts are civil judges' courts).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courts_kind_check_v2') THEN
    ALTER TABLE courts DROP CONSTRAINT IF EXISTS courts_kind_check;
    ALTER TABLE courts ADD CONSTRAINT courts_kind_check_v2 CHECK (kind IN
      ('supreme_court', 'high_court', 'district_court', 'sessions_court', 'magistrate_court',
       'civil_judge_senior', 'civil_judge_junior', 'civil_court',
       'family_court', 'tribunal', 'consumer_commission', 'other'));
  END IF;
END $$;

-- One row per place in the source's tree (a null complex = the district / High Court itself).
CREATE UNIQUE INDEX IF NOT EXISTS courts_external_key
  ON courts (external_state_code, external_district_code, external_complex_code, external_court_code)
  NULLS NOT DISTINCT
  WHERE external_state_code IS NOT NULL;

-- Search: one lower-cased text per court, every word of the query must be in it.
ALTER TABLE courts
  ADD COLUMN IF NOT EXISTS search_text text GENERATED ALWAYS AS (
    lower(name || ' ' || coalesce(complex_name, '') || ' ' || coalesce(district, '') || ' ' ||
          coalesce(taluka, '') || ' ' || coalesce(city, '') || ' ' || state)
  ) STORED;
CREATE INDEX IF NOT EXISTS courts_search_trgm ON courts USING gin (search_text gin_trgm_ops);
-- The list is sorted by (name, id); the state / district filters ignore case.
CREATE INDEX IF NOT EXISTS courts_active_name_idx ON courts (name, id) WHERE is_active;
CREATE INDEX IF NOT EXISTS courts_lower_state_district_idx ON courts (lower(state), lower(district));

-- ---------------------------------------------------------------------------------------------
-- "Court not listed": a user asks, a moderator / super approves, merges or rejects.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS court_requests (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 3 AND 200),
  state         text NOT NULL CHECK (char_length(state) BETWEEN 1 AND 100),
  district      text CHECK (char_length(district) <= 100),
  city          text CHECK (char_length(city) <= 100),
  note          text CHECK (char_length(note) <= 500),
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'merged', 'rejected')),
  -- approved: the court created from it; merged: the court that already existed.
  court_id      uuid REFERENCES courts(id) ON DELETE SET NULL,
  reject_reason text CHECK (char_length(reject_reason) <= 300),
  decided_by    uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX IF NOT EXISTS court_requests_user_idx ON court_requests (user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS court_requests_status_idx ON court_requests (status, created_at DESC, id DESC);
-- The same person can't have the same court waiting twice.
CREATE UNIQUE INDEX IF NOT EXISTS court_requests_pending_key
  ON court_requests (user_id, lower(name), lower(state), lower(coalesce(district, '')))
  WHERE status = 'pending';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'court_requests_set_updated_at') THEN
    CREATE TRIGGER court_requests_set_updated_at BEFORE UPDATE ON court_requests
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  END IF;
END $$;

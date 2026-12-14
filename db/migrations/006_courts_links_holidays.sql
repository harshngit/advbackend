-- Module 5: court details, official links, Saturday rules and richer court holidays.
-- Additive only: every new column is nullable or has a default, so the existing courts,
-- enrolments and advocate profiles are untouched. Safe to run on a database that already has data.

-- ---------------------------------------------------------------------------------------------
-- courts
-- ---------------------------------------------------------------------------------------------
ALTER TABLE courts
  ADD COLUMN IF NOT EXISTS city              text,
  ADD COLUMN IF NOT EXISTS address           text,
  ADD COLUMN IF NOT EXISTS pincode           text,
  ADD COLUMN IF NOT EXISTS phone             text,
  -- District court → its High Court; High Court bench → its principal seat.
  ADD COLUMN IF NOT EXISTS parent_court_id   uuid REFERENCES courts(id) ON DELETE SET NULL,
  -- Official links only (never guessed); null = unknown.
  ADD COLUMN IF NOT EXISTS website_url       text,
  ADD COLUMN IF NOT EXISTS ecourts_url       text,
  ADD COLUMN IF NOT EXISTS cause_list_url    text,
  -- The official page the row's data was taken from, and when a person last checked the links.
  ADD COLUMN IF NOT EXISTS source_url        text,
  ADD COLUMN IF NOT EXISTS links_verified_at timestamptz,
  -- Meaningful on High Court / Supreme Court rows: which Saturdays the courts under it sit.
  ADD COLUMN IF NOT EXISTS saturday_rule     text NOT NULL DEFAULT 'unknown';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courts_saturday_rule_check') THEN
    ALTER TABLE courts ADD CONSTRAINT courts_saturday_rule_check CHECK (saturday_rule IN
      ('all_working', 'all_closed', 'second_fourth_closed', 'first_third_closed', 'unknown'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courts_parent_not_self') THEN
    ALTER TABLE courts ADD CONSTRAINT courts_parent_not_self CHECK (parent_court_id <> id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS courts_parent_idx ON courts (parent_court_id);
CREATE INDEX IF NOT EXISTS courts_kind_idx ON courts (kind);

-- ---------------------------------------------------------------------------------------------
-- court_holidays
-- Scope: national (court_id and state null) / state (state set) / one court (court_id set).
-- applies_to splits state and national rows by tier: all / high_court / subordinate.
-- A vacation is a date range (date .. end_date); filing_open null = not known.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE court_holidays
  ADD COLUMN IF NOT EXISTS kind        text NOT NULL DEFAULT 'holiday',
  ADD COLUMN IF NOT EXISTS end_date    date,
  ADD COLUMN IF NOT EXISTS applies_to  text NOT NULL DEFAULT 'all',
  ADD COLUMN IF NOT EXISTS filing_open boolean,
  ADD COLUMN IF NOT EXISTS source_url  text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_holidays_kind_check') THEN
    ALTER TABLE court_holidays ADD CONSTRAINT court_holidays_kind_check
      CHECK (kind IN ('holiday', 'vacation'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_holidays_applies_to_check') THEN
    ALTER TABLE court_holidays ADD CONSTRAINT court_holidays_applies_to_check
      CHECK (applies_to IN ('all', 'high_court', 'subordinate'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_holidays_end_date_check') THEN
    ALTER TABLE court_holidays ADD CONSTRAINT court_holidays_end_date_check
      CHECK (end_date IS NULL OR end_date >= date);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_holidays_filing_open_check') THEN
    ALTER TABLE court_holidays ADD CONSTRAINT court_holidays_filing_open_check
      CHECK (kind = 'vacation' OR filing_open IS NULL);
  END IF;
  -- NOT VALID: checked for new and changed rows only, so an odd old row can't block the deploy.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_holidays_scope_check') THEN
    ALTER TABLE court_holidays ADD CONSTRAINT court_holidays_scope_check
      CHECK (court_id IS NULL OR state IS NULL) NOT VALID;
  END IF;
  -- One row per scope, tier, kind and start date (replaces the narrower 001 key).
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_holidays_court_id_state_date_key') THEN
    ALTER TABLE court_holidays DROP CONSTRAINT court_holidays_court_id_state_date_key;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_holidays_scope_date_key') THEN
    ALTER TABLE court_holidays ADD CONSTRAINT court_holidays_scope_date_key
      UNIQUE NULLS NOT DISTINCT (court_id, state, date, applies_to, kind);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS court_holidays_state_date_idx ON court_holidays (state, date);
CREATE INDEX IF NOT EXISTS court_holidays_court_date_idx ON court_holidays (court_id, date);

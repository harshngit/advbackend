-- Module 8: limitation calculator (plans/08-limitation.md §2).
-- Additive and safe to run twice: IF NOT EXISTS columns, guarded constraints. Existing rules
-- (e.g. from db/seeds/002_limitation_rules.sql) become `draft`: the app only uses rules an admin
-- has approved.

-- ---------------------------------------------------------------------------------------------
-- limitation_rules: draft / approved
-- ---------------------------------------------------------------------------------------------
ALTER TABLE limitation_rules
  ADD COLUMN IF NOT EXISTS status       text NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS source       text,
  ADD COLUMN IF NOT EXISTS approved_at  timestamptz,
  ADD COLUMN IF NOT EXISTS approved_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'limitation_rules_status_check') THEN
    ALTER TABLE limitation_rules ADD CONSTRAINT limitation_rules_status_check
      CHECK (status IN ('draft', 'approved'));
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- limitation_calcs: custom periods, the uncertain range, a snapshot of the result, diary link
-- ---------------------------------------------------------------------------------------------
ALTER TABLE limitation_calcs ALTER COLUMN rule_code DROP NOT NULL;

ALTER TABLE limitation_calcs
  ADD COLUMN IF NOT EXISTS custom_days           integer,
  ADD COLUMN IF NOT EXISTS custom_months         integer,
  ADD COLUMN IF NOT EXISTS custom_label          text,
  ADD COLUMN IF NOT EXISTS title                 text,
  ADD COLUMN IF NOT EXISTS raw_last_date         date,
  ADD COLUMN IF NOT EXISTS latest_possible_date  date,
  ADD COLUMN IF NOT EXISTS result                jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS diary_event_id        uuid REFERENCES diary_events(id) ON DELETE SET NULL;

DO $$
BEGIN
  -- Either a rule or a custom period (exactly one unit). NOT VALID: no scan of existing rows.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'limitation_calcs_rule_or_custom') THEN
    ALTER TABLE limitation_calcs ADD CONSTRAINT limitation_calcs_rule_or_custom
      CHECK ((rule_code IS NOT NULL) <> (custom_days IS NOT NULL OR custom_months IS NOT NULL)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'limitation_calcs_custom_one_unit') THEN
    ALTER TABLE limitation_calcs ADD CONSTRAINT limitation_calcs_custom_one_unit
      CHECK (custom_days IS NULL OR custom_months IS NULL) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS limitation_calcs_advocate_idx ON limitation_calcs (advocate_id, id DESC);
CREATE INDEX IF NOT EXISTS limitation_calcs_case_idx ON limitation_calcs (case_id) WHERE case_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS limitation_calcs_diary_event_idx ON limitation_calcs (diary_event_id)
  WHERE diary_event_id IS NOT NULL;

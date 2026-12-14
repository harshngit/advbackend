-- Module 5 fix: a High Court's own Saturday rule is not the rule of the district / subordinate
-- courts under it. High Court rows get a separate rule for their subordinate courts.
-- Additive: new column with a default, so existing rows are untouched.
ALTER TABLE courts
  ADD COLUMN IF NOT EXISTS subordinate_saturday_rule text NOT NULL DEFAULT 'unknown';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courts_subordinate_saturday_rule_check') THEN
    ALTER TABLE courts ADD CONSTRAINT courts_subordinate_saturday_rule_check
      CHECK (subordinate_saturday_rule IN
        ('all_working', 'all_closed', 'second_fourth_closed', 'first_third_closed', 'unknown'));
  END IF;
END $$;

-- Legal news: a "sports" category (GNews sports headlines + sports keywords) and its admin-editable
-- keyword list. Additive, safe to run twice.

ALTER TABLE legal_news_settings ADD COLUMN IF NOT EXISTS sports_keywords jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'legal_updates_news_category_check'
       AND pg_get_constraintdef(oid) LIKE '%sports%'
  ) THEN
    ALTER TABLE legal_updates DROP CONSTRAINT IF EXISTS legal_updates_news_category_check;
    ALTER TABLE legal_updates ADD CONSTRAINT legal_updates_news_category_check
      CHECK (news_category IS NULL
             OR news_category IN ('court', 'legislation', 'profession', 'sports', 'politics', 'policy'));
  END IF;
END $$;

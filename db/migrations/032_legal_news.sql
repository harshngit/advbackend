-- =============================================================================
-- Module 20c: legal news imported from a news API into the 20a legal updates
-- (plans/20c-legal-news.md). Additive only and safe to run twice.
--
-- A news row keeps only metadata: title, a short description (excerpt, <= 300 chars), the
-- publisher (source), the article's own date (published_at), the original link (source_url) and
-- an image LINK. It never has a body: the CHECKs below make storing article text impossible.
-- =============================================================================

ALTER TABLE legal_updates
  ADD COLUMN IF NOT EXISTS source_type         text NOT NULL DEFAULT 'editorial',
  ADD COLUMN IF NOT EXISTS provider            text,
  ADD COLUMN IF NOT EXISTS provider_article_id text,
  ADD COLUMN IF NOT EXISTS url_normalised      text,
  ADD COLUMN IF NOT EXISTS image_url           text,
  ADD COLUMN IF NOT EXISTS matched_search      text,
  ADD COLUMN IF NOT EXISTS imported_at         timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_by         uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at         timestamptz,
  ADD COLUMN IF NOT EXISTS reject_reason       text;

-- News has no body (editorial rows still must have one: see legal_updates_shape_check).
ALTER TABLE legal_updates ALTER COLUMN body_md DROP NOT NULL;

DO $$
BEGIN
  -- status: add pending / rejected (news review), keeping the 001 values.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'legal_updates_status_check'
                    AND pg_get_constraintdef(oid) LIKE '%pending%') THEN
    ALTER TABLE legal_updates DROP CONSTRAINT IF EXISTS legal_updates_status_check;
    ALTER TABLE legal_updates ADD CONSTRAINT legal_updates_status_check
      CHECK (status IN ('draft', 'published', 'archived', 'pending', 'rejected'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_updates_source_type_check') THEN
    ALTER TABLE legal_updates ADD CONSTRAINT legal_updates_source_type_check
      CHECK (source_type IN ('editorial', 'news'));
  END IF;
  -- Editorial: a body, never pending / rejected. News: provider + link, and NEVER a body.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_updates_shape_check') THEN
    ALTER TABLE legal_updates ADD CONSTRAINT legal_updates_shape_check CHECK (
      (source_type = 'editorial' AND body_md IS NOT NULL AND status NOT IN ('pending', 'rejected'))
      OR (source_type = 'news' AND body_md IS NULL AND provider IS NOT NULL
          AND url_normalised IS NOT NULL AND source_url IS NOT NULL)
    );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS legal_updates_provider_article_uq
  ON legal_updates (provider, provider_article_id) WHERE provider_article_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS legal_updates_news_url_uq
  ON legal_updates (url_normalised) WHERE source_type = 'news';
CREATE INDEX IF NOT EXISTS legal_updates_review_idx
  ON legal_updates (imported_at DESC, id DESC) WHERE status = 'pending';

-- One counter per India date: every call to the news API (job, dry run, retry) reserves a credit
-- here BEFORE it is made, so the daily cap holds across processes and restarts.
CREATE TABLE IF NOT EXISTS legal_news_credit_days (
  day          date PRIMARY KEY,
  credits_used integer NOT NULL DEFAULT 0 CHECK (credits_used >= 0),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Legal news from GNews (LEGAL_NEWS_PROVIDER=gnews): the article text is stored (plain text, shown
-- only while LEGAL_NEWS_SHOW_FULL_CONTENT=true and body_available), the GNews article id, a
-- category (court / legislation / profession / policy), the publisher's home page + country, a
-- per-provider daily request counter, admin-editable filter lists and a publisher blocklist.
-- Additive, safe to run twice. Old NewsData rows are untouched (body_available = false).

ALTER TABLE legal_updates ADD COLUMN IF NOT EXISTS content_text text;
ALTER TABLE legal_updates ADD COLUMN IF NOT EXISTS body_available boolean NOT NULL DEFAULT false;
ALTER TABLE legal_updates ADD COLUMN IF NOT EXISTS gnews_id text;
ALTER TABLE legal_updates ADD COLUMN IF NOT EXISTS news_category text;
ALTER TABLE legal_updates ADD COLUMN IF NOT EXISTS source_home_url text;
ALTER TABLE legal_updates ADD COLUMN IF NOT EXISTS source_country text;
ALTER TABLE legal_updates ADD COLUMN IF NOT EXISTS source_host text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_updates_news_category_check') THEN
    ALTER TABLE legal_updates ADD CONSTRAINT legal_updates_news_category_check
      CHECK (news_category IS NULL OR news_category IN ('court', 'legislation', 'profession', 'policy'));
  END IF;
  -- Article text only on news rows, at most 20 000 characters.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_updates_content_text_check') THEN
    ALTER TABLE legal_updates ADD CONSTRAINT legal_updates_content_text_check
      CHECK (content_text IS NULL OR (source_type = 'news' AND char_length(content_text) <= 20000));
  END IF;
  -- A body needs text.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_updates_body_available_check') THEN
    ALTER TABLE legal_updates ADD CONSTRAINT legal_updates_body_available_check
      CHECK (NOT body_available OR content_text IS NOT NULL);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS legal_updates_gnews_id_unique
  ON legal_updates (gnews_id) WHERE gnews_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS legal_updates_news_host
  ON legal_updates (source_host) WHERE source_type = 'news';
-- "Very similar title" duplicate check (pg_trgm).
CREATE INDEX IF NOT EXISTS legal_updates_news_title_trgm
  ON legal_updates USING gin (title gin_trgm_ops) WHERE source_type = 'news';

-- Requests per provider and UTC day (GNews resets at 00:00 UTC). stopped_at: quota / bad key →
-- no more requests that day.
CREATE TABLE IF NOT EXISTS legal_news_request_days (
  provider    text NOT NULL,
  day         date NOT NULL,
  used        integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  stopped_at  timestamptz,
  stop_reason text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, day)
);

-- One row: the keyword lists admins edit (null = the defaults in code), the last import report and
-- the last successful run (GNews `from`).
CREATE TABLE IF NOT EXISTS legal_news_settings (
  id                 smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  keywords           jsonb,
  blocked_words      jsonb,
  trusted_publishers jsonb,
  last_run           jsonb,
  last_run_at        timestamptz,
  last_success_at    timestamptz,
  updated_by         uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
INSERT INTO legal_news_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Blocked publishers (host name without www.): their items are hidden at once and never imported.
CREATE TABLE IF NOT EXISTS legal_news_blocked_publishers (
  host       text PRIMARY KEY CHECK (host = lower(host) AND char_length(host) BETWEEN 3 AND 253),
  reason     text CHECK (reason IS NULL OR char_length(reason) <= 300),
  created_by uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Old rows: the publisher host from the link, so a block hides them too.
UPDATE legal_updates
   SET source_host = regexp_replace(lower(split_part(split_part(source_url, '://', 2), '/', 1)), '^www\.', '')
 WHERE source_type = 'news' AND source_host IS NULL AND source_url LIKE 'https://%';

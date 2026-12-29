-- Module 17-4b: live-stream links found automatically on the courts' official websites.
-- Additive, safe to run twice. Links only (no video); every found link keeps the official page
-- it was found on (source_page_url). Admin-added links (17-4) are unchanged: source = 'admin'.

-- 'web' = a link on any https domain, allowed only when it was found on the court's official page.
ALTER TABLE court_live_streams DROP CONSTRAINT IF EXISTS court_live_streams_kind_check;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_live_streams_kind_check_v2') THEN
    ALTER TABLE court_live_streams ADD CONSTRAINT court_live_streams_kind_check_v2
      CHECK (kind IN ('gov', 'nic', 'youtube', 'web'));
  END IF;
END $$;

ALTER TABLE court_live_streams
  ADD COLUMN IF NOT EXISTS source           text NOT NULL DEFAULT 'admin',
  ADD COLUMN IF NOT EXISTS found_href       text,
  ADD COLUMN IF NOT EXISTS source_page_url  text,
  ADD COLUMN IF NOT EXISTS found_at         timestamptz,
  ADD COLUMN IF NOT EXISTS last_checked_at  timestamptz,
  ADD COLUMN IF NOT EXISTS status           text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS fail_count       integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_live_streams_source_check') THEN
    ALTER TABLE court_live_streams ADD CONSTRAINT court_live_streams_source_check
      CHECK (source IN ('admin', 'discovered'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_live_streams_status_check') THEN
    ALTER TABLE court_live_streams ADD CONSTRAINT court_live_streams_status_check
      CHECK (status IN ('active', 'broken'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS court_live_streams_found_uq
  ON court_live_streams (court_id, found_href)
  WHERE source = 'discovered' AND deleted_at IS NULL;

-- One row per court checked: what the last discovery run saw on its official homepage.
CREATE TABLE IF NOT EXISTS court_stream_discovery (
  court_id      uuid PRIMARY KEY REFERENCES courts(id) ON DELETE CASCADE,
  homepage_url  text,
  status        text NOT NULL CHECK (status IN ('found', 'not_found', 'blocked', 'error', 'skipped')),
  links_found   integer NOT NULL DEFAULT 0,
  error         text,
  last_run_at   timestamptz NOT NULL DEFAULT now()
);

-- Module 18a: proxy counsel (plans/18-feed-proxy.md). The table exists since 001; this adds the
-- prefill / snapshot columns, the no_show status, the diary link and the report target.
-- Additive; safe to run twice.
ALTER TABLE proxy_requests
  ADD COLUMN IF NOT EXISTS hearing_id uuid REFERENCES hearings(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS stage text,
  ADD COLUMN IF NOT EXISTS case_type text,
  ADD COLUMN IF NOT EXISTS courtroom text,
  -- Encrypted (lib/crypto); shown to the requester and the responder after accepting.
  ADD COLUMN IF NOT EXISTS case_no_enc text,
  ADD COLUMN IF NOT EXISTS case_title_enc text,
  ADD COLUMN IF NOT EXISTS released_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS no_show_at timestamptz,
  ADD COLUMN IF NOT EXISTS removed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'proxy_requests_status_check'
                 AND pg_get_constraintdef(oid) LIKE '%no_show%') THEN
    ALTER TABLE proxy_requests DROP CONSTRAINT IF EXISTS proxy_requests_status_check;
    ALTER TABLE proxy_requests ADD CONSTRAINT proxy_requests_status_check CHECK (status IN
      ('open', 'accepted', 'completed', 'cancelled', 'expired', 'no_show')) NOT VALID;
  END IF;
  -- A purged responder leaves accepted_by NULL on finished rows ("Deleted user"); only an
  -- accepted (still running) request needs one.
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'proxy_requests_accepted'
             AND pg_get_constraintdef(oid) LIKE '%completed%') THEN
    ALTER TABLE proxy_requests DROP CONSTRAINT proxy_requests_accepted;
    ALTER TABLE proxy_requests ADD CONSTRAINT proxy_requests_accepted
      CHECK (status <> 'accepted' OR accepted_by IS NOT NULL) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reports_target_type_check'
                 AND pg_get_constraintdef(oid) LIKE '%proxy_request%') THEN
    ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check;
    ALTER TABLE reports ADD CONSTRAINT reports_target_type_check CHECK (target_type IN
      ('user', 'advocate', 'post', 'comment', 'job', 'message', 'sos', 'open_request',
       'proxy_request')) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS proxy_requests_running_idx ON proxy_requests (needed_at)
  WHERE status IN ('open', 'accepted');

-- The responder's diary entry for an accepted request (removed with it).
ALTER TABLE diary_events
  ADD COLUMN IF NOT EXISTS proxy_request_id uuid REFERENCES proxy_requests(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS diary_events_proxy_request_key ON diary_events (proxy_request_id)
  WHERE proxy_request_id IS NOT NULL;

-- =============================================================================
-- Module 15d-3: reports on open client requests, refund + push job indexes
-- (plans/15d-open-requests.md). Additive only and safe to run twice.
-- =============================================================================

-- reports.target_type: add 'open_request' while keeping the 001 list.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'reports_target_type_check'
                    AND pg_get_constraintdef(oid) LIKE '%open_request%') THEN
    ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check;
    ALTER TABLE reports ADD CONSTRAINT reports_target_type_check CHECK (target_type IN
      ('user', 'advocate', 'post', 'comment', 'job', 'message', 'sos', 'open_request')) NOT VALID;
  END IF;
END $$;

-- Refund job: accepts not refunded yet, oldest first.
CREATE INDEX IF NOT EXISTS open_request_advocates_refund_idx
  ON open_request_advocates (accepted_at) WHERE state = 'accepted' AND refunded_at IS NULL;
-- Nearby push job: open requests nobody was told about yet.
CREATE INDEX IF NOT EXISTS open_requests_notify_idx
  ON open_requests (created_at) WHERE status = 'open' AND notified_at IS NULL;
-- Purge: ended requests by end time.
CREATE INDEX IF NOT EXISTS open_requests_ended_idx
  ON open_requests (ended_at) WHERE ended_at IS NOT NULL;

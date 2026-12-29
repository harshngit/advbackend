-- Module 17-4b: what a court link is for. Additive, safe to run twice.
-- live_stream = watch the court live (default; every discovered link) | vc_link = join a hearing by
-- video call (Webex / Zoom) | display_board = live case status board (no video).
ALTER TABLE court_live_streams
  ADD COLUMN IF NOT EXISTS link_type text NOT NULL DEFAULT 'live_stream';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'court_live_streams_link_type_check') THEN
    ALTER TABLE court_live_streams ADD CONSTRAINT court_live_streams_link_type_check
      CHECK (link_type IN ('live_stream', 'vc_link', 'display_board'));
  END IF;
END $$;

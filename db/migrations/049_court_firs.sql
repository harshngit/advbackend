-- Module 17-9: FIR PDF (behind COURT_FIR_PDF). Additive, safe to run twice. One row per FIR
-- (state + station + number + year), shared by every linked advocate: bought once, stored, served
-- from our storage after that.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%fir_pdf%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update', 'chat_group_photo',
       'feed_video', 'feed_video_thumb', 'blog_cover', 'court_order', 'fir_pdf'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS court_firs (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  fir_key           text NOT NULL UNIQUE,
  state_code        text NOT NULL,
  station           text,
  station_code      text,
  district          text,
  fir_number        text NOT NULL,
  fir_year          integer,
  lookup_status     text,
  lookup            jsonb,
  provider_fir_id   text,
  status            text NOT NULL DEFAULT 'none'
                      CHECK (status IN ('none', 'fetching', 'ready', 'unavailable')),
  fetch_request_id  text,
  fetch_started_at  timestamptz,
  next_poll_at      timestamptz,
  requested_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  waiting_users     uuid[] NOT NULL DEFAULT '{}',
  file_id           uuid REFERENCES files(id) ON DELETE SET NULL,
  sha256            text,
  size_bytes        bigint,
  fetched_at        timestamptz,
  error             text,
  looked_up_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_firs_fetching_idx ON court_firs (next_poll_at) WHERE status = 'fetching';

CREATE TABLE IF NOT EXISTS court_fir_downloads (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  fir_id      uuid NOT NULL REFERENCES court_firs(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  case_id     uuid REFERENCES cases(id) ON DELETE SET NULL,
  served_from text NOT NULL CHECK (served_from IN ('provider', 'storage')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_fir_downloads_fir_idx ON court_fir_downloads (fir_id, created_at DESC);

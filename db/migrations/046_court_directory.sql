-- Module 17-6 / 17-6b: judges on cases and courtrooms; court directory with judges. Additive, safe
-- to run twice. Filled from the FREE court-structure walk (states → districts → complexes →
-- courts); public information only, no ratings.

-- One court complex (or High Court bench) of the provider, mapped to our court.
CREATE TABLE IF NOT EXISTS court_complexes_ext (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  state_code      text NOT NULL CHECK (state_code ~ '^[A-Za-z0-9]{1,10}$'),
  state_name      text,
  district_code   text NOT NULL CHECK (district_code ~ '^[A-Za-z0-9]{1,10}$'),
  district_name   text,
  complex_code    text NOT NULL CHECK (complex_code ~ '^[A-Za-z0-9._-]{1,40}$'),
  complex_name    text,
  court_id        uuid REFERENCES courts(id) ON DELETE SET NULL,
  -- auto = matched by code; admin = set by an admin (never overwritten by the walk).
  mapping_source  text CHECK (mapping_source IS NULL OR mapping_source IN ('auto', 'admin')),
  mapped_by       uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  last_synced_at  timestamptz,
  sync_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (state_code, district_code, complex_code)
);
CREATE INDEX IF NOT EXISTS court_complexes_ext_court_idx ON court_complexes_ext (court_id);

-- One courtroom (provider `court` id) of a complex with its current judge(s).
CREATE TABLE IF NOT EXISTS courtrooms (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  complex_ext_id  uuid NOT NULL REFERENCES court_complexes_ext(id) ON DELETE CASCADE,
  court_key       text NOT NULL,
  court_no        text,
  court_name      text,
  court_division  text,
  judge_raw       text,
  judge_names     text[] NOT NULL DEFAULT '{}',
  is_active       boolean NOT NULL DEFAULT true,
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (complex_ext_id, court_key)
);
CREATE INDEX IF NOT EXISTS courtrooms_judges_idx ON courtrooms USING gin (judge_names);

-- Who sat in a courtroom when (seen_to NULL = now).
CREATE TABLE IF NOT EXISTS courtroom_judge_history (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  courtroom_id  uuid NOT NULL REFERENCES courtrooms(id) ON DELETE CASCADE,
  judge_names   text[] NOT NULL,
  seen_from     timestamptz NOT NULL DEFAULT now(),
  seen_to       timestamptz
);
CREATE INDEX IF NOT EXISTS courtroom_judge_history_room_idx
  ON courtroom_judge_history (courtroom_id, seen_from DESC);

-- The weekly walk, in small steps (≤ 30 requests a minute): one run + its work queue.
CREATE TABLE IF NOT EXISTS court_directory_runs (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  trigger      text NOT NULL CHECK (trigger IN ('job', 'admin')),
  status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  requests     integer NOT NULL DEFAULT 0,
  errors       integer NOT NULL DEFAULT 0,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS court_directory_runs_one_running
  ON court_directory_runs ((true)) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS court_directory_queue (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  run_id         uuid NOT NULL REFERENCES court_directory_runs(id) ON DELETE CASCADE,
  level          text NOT NULL CHECK (level IN ('root', 'state', 'district', 'complex')),
  state_code     text,
  state_name     text,
  district_code  text,
  district_name  text,
  complex_code   text,
  attempts       integer NOT NULL DEFAULT 0,
  done_at        timestamptz,
  error          text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_directory_queue_todo_idx
  ON court_directory_queue (run_id, created_at) WHERE done_at IS NULL;

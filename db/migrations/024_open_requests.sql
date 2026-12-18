-- =============================================================================
-- Module 15d-2: open client requests (plans/15d-open-requests.md).
-- Additive only and safe to run twice.
-- =============================================================================

CREATE TABLE IF NOT EXISTS open_requests (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  client_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  matter_type         text NOT NULL,
  description         text NOT NULL CHECK (char_length(description) <= 2000),
  area_text           text NOT NULL CHECK (char_length(area_text) <= 200),
  location            geography(Point, 4326) NOT NULL,   -- snapped to the ~1 km grid BEFORE saving
  urgency             text NOT NULL CHECK (urgency IN ('today', 'this_week', 'flexible')),
  preferred_mode      text NOT NULL CHECK (preferred_mode IN ('in_person', 'call', 'video', 'chat')),
  status              text NOT NULL DEFAULT 'open'
                        CHECK (status IN ('open', 'full', 'closed', 'expired', 'removed')),
  cost_credits        integer NOT NULL CHECK (cost_credits >= 0),   -- copied from config
  max_accepts         integer NOT NULL CHECK (max_accepts > 0),     -- copied from config
  accept_count        integer NOT NULL DEFAULT 0,
  expires_at          timestamptz NOT NULL,
  ended_at            timestamptz,
  closed_reason       text CHECK (closed_reason IN ('found_advocate', 'not_needed', 'other')),
  chosen_advocate_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  notified_at         timestamptz,                       -- the nearby push was handled (15d-3)
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT open_requests_accepts_check CHECK (accept_count BETWEEN 0 AND max_accepts)
);
CREATE INDEX IF NOT EXISTS open_requests_location_idx
  ON open_requests USING gist (location) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS open_requests_expiry_idx ON open_requests (status, expires_at);
CREATE INDEX IF NOT EXISTS open_requests_client_idx
  ON open_requests (client_id, created_at DESC, id DESC);

-- One row per request + advocate, only after the advocate did something with it.
CREATE TABLE IF NOT EXISTS open_request_advocates (
  request_id       uuid NOT NULL REFERENCES open_requests(id) ON DELETE CASCADE,
  advocate_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state            text NOT NULL CHECK (state IN ('seen', 'hidden', 'dismissed', 'accepted')),
  consultation_id  uuid REFERENCES consultation_requests(id) ON DELETE SET NULL,
  credits_paid     integer,
  accepted_at      timestamptz,
  refunded_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, advocate_id),
  CONSTRAINT open_request_advocates_accepted_check
    CHECK (state <> 'accepted' OR (accepted_at IS NOT NULL AND credits_paid IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS open_request_advocates_advocate_idx
  ON open_request_advocates (advocate_id, state, updated_at DESC);

-- The consultation request and lead an accept created.
ALTER TABLE consultation_requests
  ADD COLUMN IF NOT EXISTS open_request_id uuid REFERENCES open_requests(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS consultation_requests_open_request_idx
  ON consultation_requests (open_request_id) WHERE open_request_id IS NOT NULL;
-- No foreign key on purpose: the lead still says where it came from after the request is purged.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS open_request_id uuid;

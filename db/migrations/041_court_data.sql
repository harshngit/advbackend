-- =============================================================================
-- Module 17-1: court data via eCourtsIndia — link by CNR, shared snapshot, auto-sync, budget
-- (plans/17-court-data.md). Additive only and safe to run twice.
-- =============================================================================

-- Every provider call (paid or free) through the one gate. Never holds the token or a provider URL.
CREATE TABLE IF NOT EXISTS court_api_calls (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  endpoint        text NOT NULL,                       -- key from the allowlist, e.g. 'case.detail'
  method          text NOT NULL CHECK (method IN ('GET', 'POST')),
  ref             text,                                -- cnr / filename / query hash (no personal text)
  units           integer NOT NULL DEFAULT 1 CHECK (units >= 0),
  reserved_paise  bigint NOT NULL DEFAULT 0 CHECK (reserved_paise >= 0),
  price_paise     bigint NOT NULL DEFAULT 0 CHECK (price_paise >= 0),   -- what it cost (0 = not charged)
  charged         boolean NOT NULL DEFAULT false,
  refunded_at     timestamptz,                         -- bulk refresh FAILED + refunded later
  http_status     integer,
  provider_code   text,
  request_id      text,                                -- meta.request_id (support + reconciliation)
  trigger         text NOT NULL CHECK (trigger IN ('user', 'job', 'admin')),
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  served_from     text NOT NULL DEFAULT 'provider' CHECK (served_from IN ('provider', 'cache')),
  duration_ms     integer,
  day             date NOT NULL,                       -- India day of the call (budget day)
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_api_calls_day_idx ON court_api_calls (day, endpoint);
CREATE INDEX IF NOT EXISTS court_api_calls_user_idx ON court_api_calls (user_id, created_at)
  WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS court_api_calls_ref_idx ON court_api_calls (endpoint, ref);

-- Daily budget (India day). committed = reserved (in flight) + charged. Jobs have their own share.
CREATE TABLE IF NOT EXISTS court_data_spend_days (
  day                  date PRIMARY KEY,
  committed_paise      bigint NOT NULL DEFAULT 0 CHECK (committed_paise >= 0),
  job_committed_paise  bigint NOT NULL DEFAULT 0 CHECK (job_committed_paise >= 0),
  charged_paise        bigint NOT NULL DEFAULT 0 CHECK (charged_paise >= 0),
  calls                integer NOT NULL DEFAULT 0,
  charged_calls        integer NOT NULL DEFAULT 0,
  refused_calls        integer NOT NULL DEFAULT 0,
  alerted_80_at        timestamptz,
  alerted_100_at       timestamptz,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- Super-admin overrides (one row). NULL = the .env default.
CREATE TABLE IF NOT EXISTS court_data_settings (
  id                      smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  daily_budget_paise      bigint CHECK (daily_budget_paise >= 0),
  job_share_pct           integer CHECK (job_share_pct BETWEEN 0 AND 100),
  refresh_cooldown_hours  integer CHECK (refresh_cooldown_hours BETWEEN 1 AND 168),
  snapshot_fresh_hours    integer CHECK (snapshot_fresh_hours BETWEEN 1 AND 720),
  sync_hearing_soon_days  integer CHECK (sync_hearing_soon_days BETWEEN 1 AND 30),
  sync_week_days          integer CHECK (sync_week_days BETWEEN 1 AND 30),
  sync_default_days       integer CHECK (sync_default_days BETWEEN 1 AND 60),
  sync_disposed_days      integer CHECK (sync_disposed_days BETWEEN 1 AND 120),
  disposed_sync_months    integer CHECK (disposed_sync_months BETWEEN 0 AND 24),
  updated_by              uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);
INSERT INTO court_data_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ONE snapshot per CNR, shared by every advocate who linked it.
CREATE TABLE IF NOT EXISTS court_case_snapshots (
  cnr                     char(16) PRIMARY KEY CHECK (cnr ~ '^[A-Z]{4}[0-9]{12}$'),
  provider                text NOT NULL DEFAULT 'ecourtsindia',
  data                    jsonb NOT NULL,           -- normalised fields we show
  raw                     jsonb,                    -- provider data (server side only, never sent)
  data_hash               text NOT NULL,
  provider_updated_at     timestamptz,              -- entityInfo.dateModified
  fetched_at              timestamptz NOT NULL,
  refresh_status          text NOT NULL DEFAULT 'none'
                            CHECK (refresh_status IN ('none', 'pending', 'completed', 'failed')),
  refresh_requested_at    timestamptz,
  refresh_call_id         uuid REFERENCES court_api_calls(id) ON DELETE SET NULL,
  refresh_trigger         text CHECK (refresh_trigger IN ('user', 'job')),
  refresh_user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  manual_refresh_at       timestamptz,              -- last "Refresh now" (shared cooldown)
  next_sync_at            timestamptz,
  disposed_at             timestamptz,
  sync_failures           integer NOT NULL DEFAULT 0,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_case_snapshots_sync_idx ON court_case_snapshots (next_sync_at)
  WHERE next_sync_at IS NOT NULL;

-- cnr_watches (001, unused until now) = one row per advocate link.
ALTER TABLE cnr_watches
  ADD COLUMN IF NOT EXISTS case_id      uuid REFERENCES cases(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS court_id     uuid REFERENCES courts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS status       text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS linked_at    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS unlinked_at  timestamptz;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cnr_watches_status_check') THEN
    ALTER TABLE cnr_watches ADD CONSTRAINT cnr_watches_status_check
      CHECK (status IN ('active', 'unlinked'));
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS cnr_watches_case_uq ON cnr_watches (case_id) WHERE case_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cnr_watches_cnr_active_idx ON cnr_watches (cnr) WHERE status = 'active';

-- CNR establishment code (first 6 chars) → our court. Admin mappings are never overwritten.
CREATE TABLE IF NOT EXISTS court_establishments (
  code          text PRIMARY KEY CHECK (code ~ '^[A-Z]{4}[0-9]{2}$'),
  court_id      uuid NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  source        text NOT NULL CHECK (source IN ('auto', 'advocate', 'admin')),
  court_name    text,                                -- provider courtName seen (for the admin list)
  state         text,
  district      text,
  admin_id      uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Hearings that came from the court are marked and never duplicated.
ALTER TABLE hearings
  ADD COLUMN IF NOT EXISTS source     text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS court_key  text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hearings_source_check') THEN
    ALTER TABLE hearings ADD CONSTRAINT hearings_source_check CHECK (source IN ('manual', 'court'));
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS hearings_case_court_key_uq ON hearings (case_id, court_key)
  WHERE court_key IS NOT NULL;

-- The advocate Free plan: court data limits (only keys not set yet; the admin's values win).
UPDATE plans
   SET entitlements = '{"linkedCourtCasesMax": 5, "courtRefreshesPerMonth": 30,
                        "courtOrderDownloadsPerMonth": 3, "actSectionLookupsPerMonth": 50,
                        "orderAiSummariesPerMonth": 0, "firPdfDownloadsPerMonth": 0,
                        "courtCaseSearchesPerMonth": 10}'::jsonb || entitlements,
       updated_at = now()
 WHERE is_free
   AND audience = 'advocate'
   AND NOT (entitlements ?& ARRAY['linkedCourtCasesMax', 'courtRefreshesPerMonth',
            'courtOrderDownloadsPerMonth', 'actSectionLookupsPerMonth', 'orderAiSummariesPerMonth',
            'firPdfDownloadsPerMonth', 'courtCaseSearchesPerMonth']);

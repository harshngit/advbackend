-- =============================================================================
-- Module 15a: consultation requests (spec-v2 §2/§5, plans/15-consultations.md).
-- Additive only and safe to run twice (IF NOT EXISTS everywhere, constraints guarded).
--
-- Used now (15a):
--   * consultation_requests: preferred_at, starts_at, duration_min, booked_mode, place, expires_at,
--     ended_at, ended_by, end_reason;
--   * status CHECK widened: pending, proposed, accepted, declined, withdrawn, expired
--     (+ cancelled, completed, no_show: allowed now, used from 15b);
--   * one open request per client + advocate (pending or proposed);
--   * index for the expiry job.
-- Added now, unused until later (additive, nullable):
--   * cases.client_linked_at, cases.client_link_consultation_id (15c: link a case to the client);
--   * reminders source_type 'consultation' (15b: reminders for booked consultations).
-- =============================================================================

ALTER TABLE consultation_requests
  ADD COLUMN IF NOT EXISTS preferred_at timestamptz,
  ADD COLUMN IF NOT EXISTS starts_at    timestamptz,
  ADD COLUMN IF NOT EXISTS duration_min integer,
  ADD COLUMN IF NOT EXISTS booked_mode  text,
  ADD COLUMN IF NOT EXISTS place        text,
  ADD COLUMN IF NOT EXISTS expires_at   timestamptz,
  ADD COLUMN IF NOT EXISTS ended_at     timestamptz,
  ADD COLUMN IF NOT EXISTS ended_by     text,
  ADD COLUMN IF NOT EXISTS end_reason   text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consultation_requests_duration_check') THEN
    ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_duration_check
      CHECK (duration_min IS NULL OR duration_min BETWEEN 5 AND 480);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consultation_requests_booked_mode_check') THEN
    ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_booked_mode_check
      CHECK (booked_mode IS NULL OR booked_mode IN ('in_person', 'call', 'video'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consultation_requests_place_check') THEN
    ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_place_check
      CHECK (place IS NULL OR char_length(place) <= 200);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consultation_requests_ended_by_check') THEN
    ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_ended_by_check
      CHECK (ended_by IS NULL OR ended_by IN ('client', 'advocate', 'system'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consultation_requests_end_reason_check') THEN
    ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_end_reason_check
      CHECK (end_reason IS NULL OR char_length(end_reason) <= 300);
  END IF;

  -- Status list: replaced only while it is still the 001 version (no 'expired' in it).
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'consultation_requests_status_check'
      AND pg_get_constraintdef(oid) LIKE '%expired%'
  ) THEN
    ALTER TABLE consultation_requests DROP CONSTRAINT IF EXISTS consultation_requests_status_check;
    ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_status_check
      CHECK (status IN ('pending', 'proposed', 'accepted', 'declined', 'withdrawn', 'expired',
                        'cancelled', 'completed', 'no_show')) NOT VALID;
  END IF;

  -- reminders.source_type: add 'consultation' (15b) while keeping the 008 list.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'reminders_source_type_check'
      AND pg_get_constraintdef(oid) LIKE '%consultation%'
  ) THEN
    ALTER TABLE reminders DROP CONSTRAINT IF EXISTS reminders_source_type_check;
    ALTER TABLE reminders ADD CONSTRAINT reminders_source_type_check
      CHECK (source_type IN ('hearing', 'diary_event', 'limitation_calc', 'lead', 'note',
                             'consultation')) NOT VALID;
  END IF;
END $$;

-- One open request per client + advocate (pending or proposed). The 001 index covered pending only.
CREATE UNIQUE INDEX IF NOT EXISTS consultation_requests_one_open
  ON consultation_requests (client_id, advocate_id) WHERE status IN ('pending', 'proposed');
DROP INDEX IF EXISTS consultation_requests_one_pending;

-- Expiry job: open requests by expiry time.
CREATE INDEX IF NOT EXISTS consultation_requests_expiry_idx
  ON consultation_requests (expires_at) WHERE status IN ('pending', 'proposed');
-- Purge job: ended requests by end time.
CREATE INDEX IF NOT EXISTS consultation_requests_ended_idx
  ON consultation_requests (ended_at) WHERE ended_at IS NOT NULL;

-- 15c (unused now): a case linked to the client through a consultation.
ALTER TABLE cases
  ADD COLUMN IF NOT EXISTS client_linked_at timestamptz,
  ADD COLUMN IF NOT EXISTS client_link_consultation_id uuid
    REFERENCES consultation_requests(id) ON DELETE SET NULL;

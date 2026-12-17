-- =============================================================================
-- Module 15b: reschedule proposals (plans/15-consultations.md, decided 17 Dec).
-- Additive only and safe to run twice.
--   Either side proposes a new time for an accepted consultation; the other side confirms or
--   rejects. Until confirmed the booked time (starts_at …) stays. At most one open proposal: the
--   reschedule_* columns hold it (null = none).
-- Client reminders use reminders.source_type 'consultation' (added in 016).
-- =============================================================================

ALTER TABLE consultation_requests
  ADD COLUMN IF NOT EXISTS reschedule_starts_at   timestamptz,
  ADD COLUMN IF NOT EXISTS reschedule_duration_min integer,
  ADD COLUMN IF NOT EXISTS reschedule_mode        text,
  ADD COLUMN IF NOT EXISTS reschedule_place       text,
  ADD COLUMN IF NOT EXISTS reschedule_by          text,
  ADD COLUMN IF NOT EXISTS reschedule_at          timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'consultation_requests_reschedule_check') THEN
    ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_reschedule_check CHECK (
      (reschedule_starts_at IS NULL AND reschedule_by IS NULL)
      OR (reschedule_starts_at IS NOT NULL
          AND reschedule_by IN ('client', 'advocate')
          AND reschedule_duration_min BETWEEN 5 AND 480
          AND reschedule_mode IN ('in_person', 'call', 'video')
          AND (reschedule_place IS NULL OR char_length(reschedule_place) <= 200))
    );
  END IF;
END $$;

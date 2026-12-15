-- Module 7: one reminders table for every module (plans/00-architecture.md §3.1).
-- Rows are only stored here; the runner that sends them comes in Module 9.
-- Additive and safe to run twice: IF NOT EXISTS everywhere, and the backfill below is
-- ON CONFLICT DO NOTHING on (source_type, source_id, fire_at).
CREATE TABLE IF NOT EXISTS reminders (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_type  text NOT NULL,
  source_id    uuid NOT NULL,
  type         text NOT NULL,
  fire_at      timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'pending',
  attempts     integer NOT NULL DEFAULT 0,
  sent_at      timestamptz,
  last_error   text,
  data         jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminders_source_type_check') THEN
    ALTER TABLE reminders ADD CONSTRAINT reminders_source_type_check
      CHECK (source_type IN ('hearing', 'diary_event', 'limitation_calc', 'lead', 'note'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminders_status_check') THEN
    ALTER TABLE reminders ADD CONSTRAINT reminders_status_check
      CHECK (status IN ('pending', 'sent', 'cancelled', 'expired', 'failed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reminders_source_fire_key') THEN
    ALTER TABLE reminders ADD CONSTRAINT reminders_source_fire_key
      UNIQUE (source_type, source_id, fire_at);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS reminders_due_idx ON reminders (fire_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS reminders_source_idx ON reminders (source_type, source_id);
CREATE INDEX IF NOT EXISTS reminders_user_idx ON reminders (user_id);

-- One-off backfill: reminders for future hearings that already exist.
-- MUST use the same times as HEARING_REMINDERS in src/config/reminders.ts
-- (19:00 IST the evening before, 08:00 IST on the day); a test compares them.
-- Only open hearings (no outcome) of live, not-disposed cases, and only times still in the future.
INSERT INTO reminders (user_id, source_type, source_id, type, fire_at, data)
SELECT c.advocate_id, 'hearing', h.id, 'hearing.reminder', s.fire_at,
       jsonb_build_object('caseId', c.id, 'hearingId', h.id, 'date', h.date, 'slot', s.slot)
FROM hearings h
JOIN cases c ON c.id = h.case_id
CROSS JOIN LATERAL (VALUES
  ('evening_before', ((h.date - 1)::timestamp + time '19:00') AT TIME ZONE 'Asia/Kolkata'),
  ('morning_of',     (h.date::timestamp       + time '08:00') AT TIME ZONE 'Asia/Kolkata')
) AS s(slot, fire_at)
WHERE h.outcome IS NULL
  AND c.deleted_at IS NULL
  AND NOT c.disposed
  AND s.fire_at > now()
ON CONFLICT (source_type, source_id, fire_at) DO NOTHING;

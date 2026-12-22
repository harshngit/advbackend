-- 11v: SOS video calls with self-hosted LiveKit (plans/11v-sos-video.md). Additive, safe to run twice.
-- room_name = sos_<incidentId>_<callId>; joined / media times come from LiveKit webhooks.
ALTER TABLE sos_calls
  ADD COLUMN IF NOT EXISTS room_name         text,
  ADD COLUMN IF NOT EXISTS caller_joined_at  timestamptz,
  ADD COLUMN IF NOT EXISTS callee_joined_at  timestamptz,
  ADD COLUMN IF NOT EXISTS media_started_at  timestamptz,
  ADD COLUMN IF NOT EXISTS duration_sec      integer,
  ADD COLUMN IF NOT EXISTS room_closed_at    timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS sos_calls_room_uq ON sos_calls (room_name) WHERE room_name IS NOT NULL;
-- Join-timeout check: answered calls where nobody has joined yet.
CREATE INDEX IF NOT EXISTS sos_calls_join_wait_idx ON sos_calls (answered_at)
  WHERE status = 'active' AND media_started_at IS NULL;

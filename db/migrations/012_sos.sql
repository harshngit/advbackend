-- Module 11: Emergency SOS (plans/11-sos.md §6 + the 16 Dec build decisions).
-- Additive and safe to run twice: IF NOT EXISTS everywhere; constraints added only when missing
-- (NOT VALID, then validated). No existing row is changed.

-- Incidents: widening / tick bookkeeping, the requester's latest point, encrypted note.
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS band_started_at timestamptz;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS next_check_at timestamptz;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS last_wave_at timestamptz;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS last_location geography(Point, 4326);
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS last_location_at timestamptz;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS note_enc text;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS unanswered_alerted_at timestamptz;
ALTER TABLE sos_incidents ADD COLUMN IF NOT EXISTS raised_role text;
CREATE INDEX IF NOT EXISTS sos_incidents_next_check_idx ON sos_incidents (next_check_at)
  WHERE status IN ('countdown', 'active', 'responding');

-- Responders: repeat pushes reuse the first notification; latest point (sent only to the requester).
ALTER TABLE sos_responders ADD COLUMN IF NOT EXISTS notification_id uuid;
ALTER TABLE sos_responders ADD COLUMN IF NOT EXISTS push_count integer NOT NULL DEFAULT 0;
ALTER TABLE sos_responders ADD COLUMN IF NOT EXISTS last_push_at timestamptz;
ALTER TABLE sos_responders ADD COLUMN IF NOT EXISTS last_location geography(Point, 4326);
ALTER TABLE sos_responders ADD COLUMN IF NOT EXISTS last_location_at timestamptz;
CREATE INDEX IF NOT EXISTS sos_responders_incident_status_idx ON sos_responders (incident_id, status);

-- Abuse controls.
ALTER TABLE sos_settings ADD COLUMN IF NOT EXISTS limit_lifted_until timestamptz;
ALTER TABLE sos_settings ADD COLUMN IF NOT EXISTS cooldown_until timestamptz;

-- Trusted contacts, link = option A: the requester invites the matched account, the contact
-- accepts, the requester confirms. Only then is linked_user_id set (push + live location).
ALTER TABLE trusted_contacts ADD COLUMN IF NOT EXISTS link_status text NOT NULL DEFAULT 'none';
ALTER TABLE trusted_contacts ADD COLUMN IF NOT EXISTS invited_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE trusted_contacts ADD COLUMN IF NOT EXISTS link_invited_at timestamptz;
ALTER TABLE trusted_contacts ADD COLUMN IF NOT EXISTS link_accepted_at timestamptz;
ALTER TABLE trusted_contacts ADD COLUMN IF NOT EXISTS link_confirmed_at timestamptz;
CREATE INDEX IF NOT EXISTS trusted_contacts_invited_idx ON trusted_contacts (invited_user_id)
  WHERE invited_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS trusted_contacts_linked_idx ON trusted_contacts (linked_user_id)
  WHERE linked_user_id IS NOT NULL;

-- Call control (no audio / video here: the provider is plugged in later).
CREATE TABLE IF NOT EXISTS sos_calls (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  incident_id      uuid NOT NULL REFERENCES sos_incidents(id) ON DELETE CASCADE,
  caller_id        uuid REFERENCES users(id) ON DELETE SET NULL,
  callee_id        uuid REFERENCES users(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'ringing',
  provider         text NOT NULL DEFAULT 'none',
  ring_expires_at  timestamptz NOT NULL,
  started_at       timestamptz NOT NULL DEFAULT now(),
  answered_at      timestamptz,
  ended_at         timestamptz,
  end_reason       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sos_calls_incident_idx ON sos_calls (incident_id, started_at);
CREATE INDEX IF NOT EXISTS sos_calls_ringing_idx ON sos_calls (ring_expires_at) WHERE status = 'ringing';

-- Anonymous incident summary kept 7 years after the account is purged (no user ids, names,
-- phones, notes, chat or location trail; area = district of the nearest court, else a ~11 km grid).
CREATE TABLE IF NOT EXISTS sos_incident_summaries (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  incident_code       text NOT NULL UNIQUE,
  category            char(1) NOT NULL,
  raised_role         text,
  final_status        text NOT NULL,
  resolution          text,
  raised_at           timestamptz NOT NULL,
  activated_at        timestamptz,
  first_accept_at     timestamptz,
  first_reach_at      timestamptz,
  ended_at            timestamptz,
  max_band_km         integer,
  responders_notified integer NOT NULL DEFAULT 0,
  responders_accepted integer NOT NULL DEFAULT 0,
  responders_reached  integer NOT NULL DEFAULT 0,
  calls_count         integer NOT NULL DEFAULT 0,
  calls_answered      integer NOT NULL DEFAULT 0,
  calls_total_sec     integer NOT NULL DEFAULT 0,
  area                text,
  false_alert         boolean NOT NULL DEFAULT false,
  summarized_at       timestamptz NOT NULL DEFAULT now(),
  keep_until          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sos_incident_summaries_keep_idx ON sos_incident_summaries (keep_until);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trusted_contacts_link_status_check') THEN
    ALTER TABLE trusted_contacts ADD CONSTRAINT trusted_contacts_link_status_check
      CHECK (link_status IN ('none', 'invited', 'accepted', 'confirmed', 'declined')) NOT VALID;
    ALTER TABLE trusted_contacts VALIDATE CONSTRAINT trusted_contacts_link_status_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sos_calls_status_check') THEN
    ALTER TABLE sos_calls ADD CONSTRAINT sos_calls_status_check
      CHECK (status IN ('ringing', 'active', 'declined', 'missed', 'ended')) NOT VALID;
    ALTER TABLE sos_calls VALIDATE CONSTRAINT sos_calls_status_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sos_incidents_raised_role_check') THEN
    ALTER TABLE sos_incidents ADD CONSTRAINT sos_incidents_raised_role_check
      CHECK (raised_role IS NULL OR raised_role IN ('client', 'advocate')) NOT VALID;
    ALTER TABLE sos_incidents VALIDATE CONSTRAINT sos_incidents_raised_role_check;
  END IF;
END $$;

-- updated_at triggers for the new tables (same function as every other table).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'sos_calls_set_updated_at') THEN
    CREATE TRIGGER sos_calls_set_updated_at BEFORE UPDATE ON sos_calls
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'sos_incident_summaries_set_updated_at') THEN
    CREATE TRIGGER sos_incident_summaries_set_updated_at BEFORE UPDATE ON sos_incident_summaries
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  END IF;
END $$;

SELECT ensure_sos_location_partitions(2);

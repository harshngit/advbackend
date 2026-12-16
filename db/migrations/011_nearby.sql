-- Module 14: nearby advocates + locations (plans/14-nearby.md §6).
-- Additive and safe to run twice. No existing row is changed except sos_responder, which is kept
-- equal to `available` (one "available" toggle per advocate).

ALTER TABLE advocate_profiles ADD COLUMN IF NOT EXISTS chamber_location geography(Point, 4326);
ALTER TABLE advocate_profiles ADD COLUMN IF NOT EXISTS chamber_area text;
ALTER TABLE advocate_profiles ADD COLUMN IF NOT EXISTS chamber_place_id text;
ALTER TABLE advocate_profiles ADD COLUMN IF NOT EXISTS location_sharing boolean NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS advocate_profiles_chamber_gix
  ON advocate_profiles USING gist (chamber_location);
CREATE INDEX IF NOT EXISTS advocate_profiles_verified_idx
  ON advocate_profiles (user_id) WHERE status = 'verified';
CREATE INDEX IF NOT EXISTS advocate_locations_updated_idx
  ON advocate_locations (updated_at);

-- One toggle: the SOS responder flag follows `available`.
UPDATE advocate_profiles SET sos_responder = available WHERE sos_responder IS DISTINCT FROM available;

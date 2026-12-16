-- 013: Nearby search by area name (plans/14-nearby.md, follow-up).
-- Additive and safe to run twice. Chamber city text from the Google Places result, plus trigram
-- indexes for the case-insensitive partial "area" match on chamber area / city.

ALTER TABLE advocate_profiles ADD COLUMN IF NOT EXISTS chamber_city text;

CREATE INDEX IF NOT EXISTS advocate_profiles_chamber_area_trgm
  ON advocate_profiles USING gin (chamber_area gin_trgm_ops) WHERE chamber_area IS NOT NULL;
CREATE INDEX IF NOT EXISTS advocate_profiles_chamber_city_trgm
  ON advocate_profiles USING gin (chamber_city gin_trgm_ops) WHERE chamber_city IS NOT NULL;

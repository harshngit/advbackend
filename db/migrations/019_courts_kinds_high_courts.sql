-- =============================================================================
-- Courts framework, part 2 (additive, safe to run twice): more court kinds, the High Courts the
-- source does not list, and admin locks on the courts kept by hand.
-- =============================================================================

-- Same list as src/config/court-kinds.ts.
ALTER TABLE courts DROP CONSTRAINT IF EXISTS courts_kind_check_v2;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courts_kind_check_v3') THEN
    ALTER TABLE courts ADD CONSTRAINT courts_kind_check_v3 CHECK (kind IN
      ('supreme_court', 'high_court', 'district_court', 'sessions_court', 'magistrate_court',
       'civil_judge_senior', 'civil_judge_junior', 'civil_court', 'family_court', 'tribunal',
       'consumer_commission', 'commercial', 'fast_track', 'juvenile_justice_board',
       'labour_industrial', 'gram_nyayalaya', 'small_causes', 'cooperative', 'special_court',
       'railway', 'court_complex', 'other'));
  END IF;
END $$;

-- High Courts missing in the source. Locked: the court sync never changes them.
INSERT INTO courts (name, kind, state, district, city, source, admin_locked_fields) VALUES
  ('Madhya Pradesh High Court', 'high_court', 'Madhya Pradesh', 'Jabalpur', 'Jabalpur', 'manual',
   '{name,kind,district,city,taluka,parent_court_id,is_active}'),
  ('Orissa High Court', 'high_court', 'Odisha', 'Cuttack', 'Cuttack', 'manual',
   '{name,kind,district,city,taluka,parent_court_id,is_active}')
ON CONFLICT (name, state) DO NOTHING;
INSERT INTO courts (name, kind, state, district, city, source, parent_court_id, admin_locked_fields)
SELECT b.name, 'high_court', hc.state, b.place, b.place, 'manual', hc.id,
       '{name,kind,district,city,taluka,parent_court_id,is_active}'
FROM courts hc
CROSS JOIN (VALUES ('Madhya Pradesh High Court, Indore Bench', 'Indore'),
                   ('Madhya Pradesh High Court, Gwalior Bench', 'Gwalior')) AS b(name, place)
WHERE hc.name = 'Madhya Pradesh High Court' AND hc.state = 'Madhya Pradesh'
ON CONFLICT (name, state) DO NOTHING;

-- Ours, not in the source: kept as they are.
UPDATE courts
SET admin_locked_fields = '{name,kind,district,city,taluka,parent_court_id,is_active}'
WHERE source = 'manual' AND admin_locked_fields = '{}'
  AND (name, state) IN (('Pune District Consumer Commission', 'Maharashtra'),
                        ('Punjab and Haryana High Court', 'Chandigarh'));

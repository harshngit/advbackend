-- =============================================================================
-- Module 3: load the starter court directory so production has courts for the enrolment
-- "primary court" picker (deploys run migrations only, not seeds).
-- Same rows as db/seeds/001_courts.sql. Idempotent: existing (name, state) rows are left alone,
-- so courts edited later are never overwritten.
-- =============================================================================

INSERT INTO courts (name, kind, district, state, location)
SELECT c.name, c.kind, c.district, c.state, ST_SetSRID(ST_MakePoint(c.lng, c.lat), 4326)::geography
FROM (VALUES
  -- Pune (the app's mock data is Pune-centred)
  ('District and Sessions Court, Pune',          'district_court',  'Pune',            'Maharashtra',    73.8507, 18.5280),
  ('Family Court, Pune',                         'family_court',    'Pune',            'Maharashtra',    73.8476, 18.5306),
  ('Pune District Consumer Commission',          'consumer_commission', 'Pune',        'Maharashtra',    73.8530, 18.5190),
  -- Supreme Court and High Courts
  ('Supreme Court of India',                     'supreme_court',   'New Delhi',       'Delhi',          77.2398, 28.6224),
  ('High Court of Delhi',                        'high_court',      'New Delhi',       'Delhi',          77.2373, 28.6105),
  ('Bombay High Court',                          'high_court',      'Mumbai City',     'Maharashtra',    72.8306, 18.9310),
  ('Bombay High Court, Nagpur Bench',            'high_court',      'Nagpur',          'Maharashtra',    79.0747, 21.1543),
  ('Bombay High Court, Aurangabad Bench',        'high_court',      'Chhatrapati Sambhajinagar', 'Maharashtra', 75.3433, 19.8762),
  ('High Court of Bombay at Goa',                'high_court',      'North Goa',       'Goa',            73.8278, 15.4989),
  ('High Court of Karnataka',                    'high_court',      'Bengaluru Urban', 'Karnataka',      77.5913, 12.9779),
  ('Madras High Court',                          'high_court',      'Chennai',         'Tamil Nadu',     80.2876, 13.0878),
  ('Calcutta High Court',                        'high_court',      'Kolkata',         'West Bengal',    88.3432, 22.5694),
  ('High Court for the State of Telangana',      'high_court',      'Hyderabad',       'Telangana',      78.4747, 17.3713),
  ('High Court of Gujarat',                      'high_court',      'Ahmedabad',       'Gujarat',        72.5199, 23.0773),
  ('Allahabad High Court',                       'high_court',      'Prayagraj',       'Uttar Pradesh',  81.8210, 25.4560),
  ('Punjab and Haryana High Court',              'high_court',      'Chandigarh',      'Chandigarh',     76.8073, 30.7590),
  ('Rajasthan High Court',                       'high_court',      'Jodhpur',         'Rajasthan',      73.0436, 26.2134),
  ('High Court of Kerala',                       'high_court',      'Ernakulam',       'Kerala',         76.2780,  9.9850),
  -- Other district courts
  ('Tis Hazari Courts',                          'district_court',  'Central Delhi',   'Delhi',          77.2165, 28.6666),
  ('Saket District Courts',                      'district_court',  'South Delhi',     'Delhi',          77.2132, 28.5244),
  ('City Civil and Sessions Court, Mumbai',      'district_court',  'Mumbai City',     'Maharashtra',    72.8333, 18.9322),
  ('District and Sessions Court, Nagpur',        'district_court',  'Nagpur',          'Maharashtra',    79.0817, 21.1550),
  ('District and Sessions Court, Thane',         'district_court',  'Thane',           'Maharashtra',    72.9750, 19.1960),
  ('City Civil Court, Bengaluru',                'district_court',  'Bengaluru Urban', 'Karnataka',      77.5776, 12.9757)
) AS c(name, kind, district, state, lng, lat)
ON CONFLICT (name, state) DO NOTHING;

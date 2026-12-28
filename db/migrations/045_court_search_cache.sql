-- Module 17-5: find my cases (case search v2). Additive, safe to run twice.
-- One row per normalised query (+ page), shared by every advocate, fresh for 24 hours.

CREATE TABLE IF NOT EXISTS court_search_cache (
  query_hash  text PRIMARY KEY CHECK (query_hash ~ '^[0-9a-f]{64}$'),
  query       jsonb NOT NULL,
  results     jsonb NOT NULL,
  total_hits  integer,
  has_next    boolean NOT NULL DEFAULT false,
  fetched_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_search_cache_fetched_idx ON court_search_cache (fetched_at);

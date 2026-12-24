-- Module 20d-2: SEO meta fields for admin blogs (editorial only; admin endpoints only).
-- Additive, safe to run twice.

ALTER TABLE legal_updates
  ADD COLUMN IF NOT EXISTS meta_title       text,
  ADD COLUMN IF NOT EXISTS meta_description text,
  ADD COLUMN IF NOT EXISTS canonical_url    text,
  ADD COLUMN IF NOT EXISTS meta_links       jsonb NOT NULL DEFAULT '[]'::jsonb;

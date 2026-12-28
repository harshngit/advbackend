-- Module 17-4: official live-stream links per court (admin managed). Additive, safe to run twice.
-- Only https links on *.gov.in / *.nic.in, or a YouTube channel an admin confirmed as the court's
-- official one (checked in the app layer; the kind is stored).

CREATE TABLE IF NOT EXISTS court_live_streams (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  court_id    uuid NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  url         text NOT NULL CHECK (url ~ '^https://' AND length(url) <= 500),
  kind        text NOT NULL CHECK (kind IN ('gov', 'nic', 'youtube')),
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  updated_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_live_streams_court_idx
  ON court_live_streams (court_id, sort_order) WHERE deleted_at IS NULL;

-- Module 17-3: my cases today (cause-list CNR batch). Additive, safe to run twice.
-- One row per CNR + listing date, shared by every linked advocate.

CREATE TABLE IF NOT EXISTS court_listings (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  cnr           text NOT NULL CHECK (cnr ~ '^[A-Z]{4}[0-9]{12}$'),
  listing_date  date NOT NULL,
  court_no      text,
  listing_no    integer,
  judges        text[] NOT NULL DEFAULT '{}',
  court_name    text,
  list_type     text,
  listing_for   text,
  bench         text,
  raw           jsonb,
  checked_at    timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cnr, listing_date)
);
CREATE INDEX IF NOT EXISTS court_listings_date_idx ON court_listings (listing_date, cnr);

-- When each CNR was last checked (so a re-run on the same day does not pay twice).
CREATE TABLE IF NOT EXISTS court_listing_checks (
  cnr           text PRIMARY KEY CHECK (cnr ~ '^[A-Z]{4}[0-9]{12}$'),
  checked_day   date NOT NULL,
  has_listing   boolean NOT NULL,
  checked_at    timestamptz NOT NULL DEFAULT now()
);

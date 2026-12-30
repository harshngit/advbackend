-- Website: contact form submissions + legal pages (by slug, with every published version kept).
-- Additive, safe to run twice.

CREATE TABLE IF NOT EXISTS contact_submissions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_type   text NOT NULL,                 -- I am: advocate | client | other (law firm or other)
  name          text NOT NULL,
  phone         text NOT NULL,                 -- E.164 (+91XXXXXXXXXX)
  email         text,
  city          text,
  message       text NOT NULL,
  consent_at    timestamptz NOT NULL,          -- when the sender ticked "may contact me"
  status        text NOT NULL DEFAULT 'new',
  internal_note text,
  ip_hash       text,                          -- keyed hash, never the raw IP
  user_agent    text,
  handled_by    uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  handled_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_submissions_status_check') THEN
    ALTER TABLE contact_submissions ADD CONSTRAINT contact_submissions_status_check
      CHECK (status IN ('new', 'read', 'replied', 'spam'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_submissions_sender_type_check') THEN
    ALTER TABLE contact_submissions ADD CONSTRAINT contact_submissions_sender_type_check
      CHECK (sender_type IN ('advocate', 'client', 'other'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS contact_submissions_created_idx
  ON contact_submissions (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS contact_submissions_status_created_idx
  ON contact_submissions (status, created_at DESC);

-- One row per page: title + content are the working draft; `version` is the latest published
-- version (0 = never published). The public reads the latest row of legal_page_versions.
CREATE TABLE IF NOT EXISTS legal_pages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug         text NOT NULL,
  title        text NOT NULL,
  content      text NOT NULL DEFAULT '',
  status       text NOT NULL DEFAULT 'draft',
  version      integer NOT NULL DEFAULT 0,
  published_at timestamptz,
  updated_by   uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS legal_pages_slug_key ON legal_pages (slug);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_pages_status_check') THEN
    ALTER TABLE legal_pages ADD CONSTRAINT legal_pages_status_check
      CHECK (status IN ('draft', 'published'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_pages_slug_check') THEN
    ALTER TABLE legal_pages ADD CONSTRAINT legal_pages_slug_check
      CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 80);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS legal_page_versions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id      uuid NOT NULL REFERENCES legal_pages(id) ON DELETE CASCADE,
  version      integer NOT NULL,
  title        text NOT NULL,
  content      text NOT NULL,
  published_by uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS legal_page_versions_page_version_key
  ON legal_page_versions (page_id, version);

-- The starting pages, as empty drafts (nothing is public until a super admin publishes).
INSERT INTO legal_pages (slug, title) VALUES
  ('terms', 'Terms of Service'),
  ('privacy-policy', 'Privacy Policy'),
  ('refund-policy', 'Refund Policy'),
  ('community-guidelines', 'Community Guidelines'),
  ('disclaimer', 'Disclaimer'),
  ('delete-account', 'Delete Account'),
  ('about', 'About Us')
ON CONFLICT (slug) DO NOTHING;

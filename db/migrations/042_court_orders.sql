-- Module 17-2: court orders (text + certified PDF). Additive, safe to run twice.
-- One row per CNR + order filename, shared by every linked advocate: the PDF is paid for once and
-- served from our own storage after that (plans/17-court-data.md §0 17-C).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'files_purpose_check'
                    AND pg_get_constraintdef(oid) LIKE '%court_order%') THEN
    ALTER TABLE files DROP CONSTRAINT IF EXISTS files_purpose_check;
    ALTER TABLE files ADD CONSTRAINT files_purpose_check CHECK (purpose IN
      ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat',
       'act', 'note_voice', 'public_photo', 'chat_voice', 'legal_update', 'chat_group_photo',
       'feed_video', 'feed_video_thumb', 'blog_cover', 'court_order'));
  END IF;
END $$;

-- Where certified PDFs come from (NULL = ORDER_PDF_SOURCE from .env, default order-md).
ALTER TABLE court_data_settings
  ADD COLUMN IF NOT EXISTS order_pdf_source text
    CHECK (order_pdf_source IS NULL OR order_pdf_source IN ('order-md', 'order'));

CREATE TABLE IF NOT EXISTS court_orders (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  cnr              text NOT NULL CHECK (cnr ~ '^[A-Z]{4}[0-9]{12}$'),
  filename         text NOT NULL CHECK (filename ~ '^[A-Za-z0-9._-]{1,80}$'),
  kind             text NOT NULL CHECK (kind IN ('judgment', 'interim')),
  order_date       date,
  title            text,
  text_md          text,
  text_source      text CHECK (text_source IS NULL OR text_source IN ('case_detail', 'order_md')),
  file_id          uuid REFERENCES files(id) ON DELETE SET NULL,
  pdf_source       text CHECK (pdf_source IS NULL OR pdf_source IN ('order-md', 'order')),
  signed           boolean NOT NULL DEFAULT true,
  sha256           text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes       bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  fetched_at       timestamptz,
  fetched_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  -- Set when the last advocate unlinks the CNR; the PDF is purged 90 days later.
  last_unlinked_at timestamptz,
  purged_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cnr, filename)
);
CREATE INDEX IF NOT EXISTS court_orders_cnr_idx ON court_orders (cnr, order_date DESC);
CREATE INDEX IF NOT EXISTS court_orders_purge_idx
  ON court_orders (last_unlinked_at) WHERE file_id IS NOT NULL;

-- Every PDF tap: served from the provider (paid, counts to the plan) or from our storage (free).
CREATE TABLE IF NOT EXISTS court_order_downloads (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  order_id    uuid NOT NULL REFERENCES court_orders(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  case_id     uuid REFERENCES cases(id) ON DELETE SET NULL,
  served_from text NOT NULL CHECK (served_from IN ('provider', 'storage')),
  call_id     uuid,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_order_downloads_order_idx
  ON court_order_downloads (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS court_order_downloads_user_idx
  ON court_order_downloads (user_id, created_at DESC);

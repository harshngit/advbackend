-- Legal news: admin-editable allow-phrases ("corporate affairs" …) that the blocklist ignores, so
-- "affair" never drops "Ministry of Corporate Affairs". Additive, safe to run twice.
ALTER TABLE legal_news_settings ADD COLUMN IF NOT EXISTS allowed_phrases jsonb;

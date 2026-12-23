-- =============================================================================
-- One-time: imported news no longer waits for a moderator (LEGAL_NEWS_AUTO_PUBLISH, default true).
-- Items still pending from before: newer than 72 h (by published_at) → published; older → rejected.
-- Touches only news rows still pending; safe to run twice (a second run finds nothing to change
-- except items pending at that time).
-- =============================================================================
UPDATE legal_updates
SET status = 'published', reviewed_at = now(), updated_at = now()
WHERE source_type = 'news' AND status = 'pending' AND published_at > now() - interval '72 hours';

UPDATE legal_updates
SET status = 'rejected', reject_reason = 'Older than 72 h when auto-publish was switched on',
    reviewed_at = now(), updated_at = now()
WHERE source_type = 'news' AND status = 'pending';

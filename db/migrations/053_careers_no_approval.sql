-- Careers: listings go live when posted (no admin approval step any more).
-- Listings still waiting for review are published now. One whose last date to apply has already
-- passed is closed as expired instead. Safe to run twice: it only touches pending_review rows.

UPDATE jobs
SET status = 'closed',
    closed_at = now(),
    closed_reason = 'expired',
    updated_at = now()
WHERE status = 'pending_review'
  AND deleted_at IS NULL
  AND apply_by IS NOT NULL
  AND apply_by < (now() AT TIME ZONE 'Asia/Kolkata')::date;

UPDATE jobs
SET status = 'live',
    published_at = now(),
    reject_reason = NULL,
    apply_by = COALESCE(apply_by, (now() AT TIME ZONE 'Asia/Kolkata')::date + 30),
    updated_at = now()
WHERE status = 'pending_review'
  AND deleted_at IS NULL;

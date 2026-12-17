-- =============================================================================
-- Module 19a: careers (plans/19-careers.md, final decisions 17 Dec). The tables are from 001.
-- Additive only and safe to run twice.
--   jobs: city, court, remote / on-site, last date to apply, review and closing times.
--   job_applications: when the status last changed, when the CV + note were erased.
-- jobs.applicant_count stays unused (counted on read, so account purges can't make it wrong).
-- =============================================================================

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS city          text,
  ADD COLUMN IF NOT EXISTS court_id      uuid REFERENCES courts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS work_mode     text NOT NULL DEFAULT 'on_site',
  ADD COLUMN IF NOT EXISTS apply_by      date,
  ADD COLUMN IF NOT EXISTS published_at  timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_at   timestamptz,
  ADD COLUMN IF NOT EXISTS closed_at     timestamptz,
  ADD COLUMN IF NOT EXISTS closed_reason text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_work_mode_check') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_work_mode_check
      CHECK (work_mode IN ('on_site', 'remote', 'hybrid'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_closed_check') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_closed_check
      CHECK ((status = 'closed') = (closed_at IS NOT NULL)
         AND (closed_at IS NULL) = (closed_reason IS NULL)
         AND (closed_reason IS NULL OR closed_reason IN ('poster', 'filled', 'expired', 'removed')))
      NOT VALID;
  END IF;
END $$;

ALTER TABLE job_applications
  ADD COLUMN IF NOT EXISTS status_at    timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS cv_purged_at timestamptz;

CREATE INDEX IF NOT EXISTS jobs_live_idx ON jobs (published_at DESC, id DESC)
  WHERE status = 'live' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS jobs_review_idx ON jobs (created_at)
  WHERE status = 'pending_review' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS jobs_expiry_idx ON jobs (apply_by) WHERE status = 'live';
CREATE INDEX IF NOT EXISTS jobs_title_trgm_idx ON jobs USING gin (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS jobs_org_trgm_idx ON jobs USING gin (org_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS jobs_areas_idx ON jobs USING gin (practice_areas);
-- "May this poster open this CV" and "is this file still used".
CREATE INDEX IF NOT EXISTS job_applications_resume_idx ON job_applications (resume_file_id)
  WHERE resume_file_id IS NOT NULL;

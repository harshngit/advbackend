-- Module 9: notifications (push only for now) + job runner (plans/09-notifications.md §5).
-- Additive and safe to run twice: IF NOT EXISTS everywhere; constraints added only when missing.
-- No existing row is changed (pending reminders stay pending; the runner expires old ones).

-- In-app rows: dedupe key (same event twice → one row, one push) and the catalog priority.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS dedupe_key text;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS priority text;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_dedupe_key
  ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_read_at_idx
  ON notifications (read_at) WHERE read_at IS NOT NULL;

-- One row per delivery attempt target (push: one per signed-in device with a token).
-- SMS / email are not built yet: no rows are written for them.
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  notification_id      uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel              text NOT NULL,
  session_id           uuid REFERENCES sessions(id) ON DELETE SET NULL,
  target_masked        text,
  provider             text NOT NULL,
  title                text NOT NULL,     -- the text actually sent (generic unless the user opted in)
  body                 text,
  status               text NOT NULL DEFAULT 'queued',
  attempts             integer NOT NULL DEFAULT 0,
  next_attempt_at      timestamptz,       -- due time while queued / retrying; NULL when final
  provider_message_id  text,
  error                text,
  sent_at              timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notification_deliveries_channel_check') THEN
    ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_channel_check
      CHECK (channel IN ('push', 'sms', 'email')) NOT VALID;
    ALTER TABLE notification_deliveries VALIDATE CONSTRAINT notification_deliveries_channel_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notification_deliveries_status_check') THEN
    ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_status_check
      CHECK (status IN ('queued', 'sent', 'failed', 'skipped')) NOT VALID;
    ALTER TABLE notification_deliveries VALIDATE CONSTRAINT notification_deliveries_status_check;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS notification_deliveries_due_idx
  ON notification_deliveries (next_attempt_at)
  WHERE status IN ('queued', 'failed') AND next_attempt_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS notification_deliveries_notification_idx
  ON notification_deliveries (notification_id);
CREATE INDEX IF NOT EXISTS notification_deliveries_user_idx
  ON notification_deliveries (user_id);
CREATE INDEX IF NOT EXISTS notification_deliveries_created_idx
  ON notification_deliveries (created_at);

-- Per-user settings that are not per type.
CREATE TABLE IF NOT EXISTS notification_settings (
  user_id                      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  show_details_on_lock_screen  boolean NOT NULL DEFAULT false,
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now()
);

-- Reminders: retry time after a failed attempt.
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;

-- Last run of each background job (src/jobs/).
CREATE TABLE IF NOT EXISTS job_runs (
  name              text PRIMARY KEY,
  last_started_at   timestamptz,
  last_finished_at  timestamptz,
  last_status       text,
  last_report       jsonb,
  last_error        text,
  runs              integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Admin notifications: in-app list for admin console users (no push / app for admins).
CREATE TABLE IF NOT EXISTS admin_notifications (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  admin_id    uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  type        text NOT NULL,
  title       text NOT NULL,
  body        text,
  data        jsonb NOT NULL DEFAULT '{}',   -- ids for links, e.g. { submissionId }
  dedupe_key  text,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS admin_notifications_admin_dedupe_key
  ON admin_notifications (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS admin_notifications_admin_idx
  ON admin_notifications (admin_id, read_at, created_at DESC);

-- updated_at triggers, same as 001 (only when missing, so a re-run is a no-op).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notification_deliveries', 'notification_settings', 'job_runs', 'admin_notifications'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgname = t || '_set_updated_at' AND NOT tgisinternal
    ) AND EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'set_updated_at') THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
        t || '_set_updated_at', t
      );
    END IF;
  END LOOP;
END $$;

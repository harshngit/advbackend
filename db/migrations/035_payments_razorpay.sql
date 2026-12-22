-- =============================================================================
-- Module 22-2: Razorpay webhooks (plans/22-monetisation-recording.md).
-- Additive only and safe to run twice.
-- =============================================================================

-- One row per Razorpay webhook event (x-razorpay-event-id): a repeat is ignored. Written in the
-- same transaction as the change the event makes.
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  event_id     text PRIMARY KEY CHECK (char_length(event_id) <= 100),
  event        text NOT NULL,
  result       text,
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_webhook_events_received_idx ON payment_webhook_events (received_at);

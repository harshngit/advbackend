-- Module 17-8: AI summary of a court order (behind COURT_ORDER_AI). Additive, safe to run twice.
-- One row per order, shared: generated once, paid once (aiAnalysis null / 524 = not charged).
CREATE TABLE IF NOT EXISTS court_order_ai (
  order_id      uuid PRIMARY KEY REFERENCES court_orders(id) ON DELETE CASCADE,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed')),
  analysis      jsonb,
  attempts      integer NOT NULL DEFAULT 0,
  next_try_at   timestamptz NOT NULL DEFAULT now(),
  requested_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  waiting_users uuid[] NOT NULL DEFAULT '{}',
  error         text,
  ready_at      timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS court_order_ai_due_idx ON court_order_ai (next_try_at) WHERE status = 'pending';

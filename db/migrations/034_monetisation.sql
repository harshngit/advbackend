-- =============================================================================
-- Module 22-1: dynamic plans, coupons, entitlements (plans/22-monetisation-recording.md).
-- Additive only and safe to run twice. Money in paise, INR only.
-- =============================================================================

-- Plans: created and edited by a super admin. `entitlements` holds only keys from the catalog in
-- src/modules/billing/catalog.ts (integer, or null = unlimited). One FREE plan per audience: used by
-- everyone without an active paid plan; it can be edited but never archived or sold.
CREATE TABLE IF NOT EXISTS plans (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description     text CHECK (char_length(description) <= 1000),
  price_paise     bigint NOT NULL CHECK (price_paise >= 0),
  billing_period  text NOT NULL CHECK (billing_period IN ('monthly', 'yearly', 'one_time')),
  audience        text NOT NULL CHECK (audience IN ('client', 'advocate')),
  entitlements    jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_free         boolean NOT NULL DEFAULT false,
  is_active       boolean NOT NULL DEFAULT true,
  sort_order      integer NOT NULL DEFAULT 0,
  archived_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plans_free_price CHECK (NOT is_free OR price_paise = 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS plans_one_free_per_audience ON plans (audience) WHERE is_free;
CREATE INDEX IF NOT EXISTS plans_list_idx ON plans (audience, sort_order) WHERE archived_at IS NULL;

-- Default FREE plans: every limit unlimited (null) until the admin sets numbers.
INSERT INTO plans (name, description, price_paise, billing_period, audience, entitlements, is_free, sort_order)
SELECT 'Free', 'Included with every client account.', 0, 'monthly', 'client',
       '{"consultationRequestsPerMonth": null, "openRequestsPerMonth": null, "storageMb": null}'::jsonb,
       true, 0
WHERE NOT EXISTS (SELECT 1 FROM plans WHERE audience = 'client' AND is_free);
INSERT INTO plans (name, description, price_paise, billing_period, audience, entitlements, is_free, sort_order)
SELECT 'Free', 'Included with every advocate account.', 0, 'monthly', 'advocate',
       '{"storageMb": null, "activeCasesMax": null, "jobPostsPerMonth": null, "proxyRequestsPerMonth": null, "creditsIncluded": 0}'::jsonb,
       true, 0
WHERE NOT EXISTS (SELECT 1 FROM plans WHERE audience = 'advocate' AND is_free);

-- Coupons: code is unique ignoring case. plan_ids NULL = all plans.
CREATE TABLE IF NOT EXISTS coupons (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  code                text NOT NULL CHECK (code ~ '^[A-Za-z0-9_-]{3,32}$'),
  kind                text NOT NULL CHECK (kind IN ('percent', 'fixed')),
  value               bigint NOT NULL CHECK (value > 0),           -- percent 1–100, or paise
  max_discount_paise  bigint CHECK (max_discount_paise > 0),
  valid_from          timestamptz,
  valid_to            timestamptz,
  total_limit         integer CHECK (total_limit > 0),
  per_user_limit      integer CHECK (per_user_limit > 0),
  plan_ids            uuid[],
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT coupons_percent CHECK (kind <> 'percent' OR value <= 100),
  CONSTRAINT coupons_window CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from < valid_to)
);
CREATE UNIQUE INDEX IF NOT EXISTS coupons_code_key ON coupons (lower(code));

-- Orders: the price is copied here when the order is made, so editing a plan never changes it.
CREATE TABLE IF NOT EXISTS payment_orders (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id              uuid NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  coupon_id            uuid REFERENCES coupons(id) ON DELETE SET NULL,
  coupon_code          text,
  price_paise          bigint NOT NULL CHECK (price_paise >= 0),
  discount_paise       bigint NOT NULL DEFAULT 0 CHECK (discount_paise >= 0),
  amount_paise         bigint NOT NULL CHECK (amount_paise >= 0),
  currency             text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  plan_snapshot        jsonb NOT NULL,
  provider             text NOT NULL CHECK (provider IN ('none', 'razorpay')),
  provider_order_id    text UNIQUE,
  provider_payment_id  text,
  provider_refund_id   text,
  status               text NOT NULL DEFAULT 'created'
                         CHECK (status IN ('created', 'paid', 'granted', 'failed', 'refunded', 'expired')),
  expires_at           timestamptz NOT NULL,
  paid_at              timestamptz,
  granted_at           timestamptz,
  failed_at            timestamptz,
  refunded_at          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_orders_amount CHECK (amount_paise = price_paise - discount_paise)
);
CREATE INDEX IF NOT EXISTS payment_orders_user_idx ON payment_orders (user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS payment_orders_list_idx ON payment_orders (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS payment_orders_pending_idx ON payment_orders (expires_at) WHERE status = 'created';

-- Plan subscriptions (not the old store `subscriptions` table): one active per user. price_paise / plan_snapshot = what the buyer paid for.
-- Limits are read from the CURRENT plan, so an admin change applies at once to everyone on it.
CREATE TABLE IF NOT EXISTS plan_subscriptions (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id         uuid NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  order_id        uuid NOT NULL UNIQUE REFERENCES payment_orders(id) ON DELETE CASCADE,
  price_paise     bigint NOT NULL CHECK (price_paise >= 0),
  paid_paise      bigint NOT NULL CHECK (paid_paise >= 0),
  plan_snapshot   jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'refunded')),
  starts_at       timestamptz NOT NULL DEFAULT now(),
  ends_at         timestamptz,                      -- NULL = one-time plan, no end
  ended_at        timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS plan_subscriptions_one_active ON plan_subscriptions (user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS plan_subscriptions_expiry_idx ON plan_subscriptions (ends_at) WHERE status = 'active';

-- Coupon use: a row ONLY after a successful payment (or a 100% coupon grant).
CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  coupon_id       uuid NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id        uuid NOT NULL UNIQUE REFERENCES payment_orders(id) ON DELETE CASCADE,
  discount_paise  bigint NOT NULL CHECK (discount_paise >= 0),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coupon_redemptions_coupon_idx ON coupon_redemptions (coupon_id, user_id);

-- Payment ledger: one row per event, never changed (same rule as credit_ledger). user_id has no
-- foreign key on purpose: the money history outlives an account purge.
CREATE TABLE IF NOT EXISTS payment_ledger (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  order_id      uuid NOT NULL,
  user_id       uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN
                  ('order_created', 'payment_captured', 'payment_failed', 'granted', 'refunded', 'expired')),
  amount_paise  bigint NOT NULL CHECK (amount_paise >= 0),
  currency      text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  provider      text NOT NULL,
  provider_ref  text,
  op_key        text NOT NULL UNIQUE,               -- each event is written at most once
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_ledger_order_idx ON payment_ledger (order_id, created_at);

CREATE OR REPLACE FUNCTION payment_ledger_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'payment_ledger rows are never changed or deleted: add a new row';
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'payment_ledger_no_change') THEN
    CREATE TRIGGER payment_ledger_no_change BEFORE UPDATE OR DELETE ON payment_ledger
      FOR EACH ROW EXECUTE FUNCTION payment_ledger_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'payment_ledger_no_truncate') THEN
    CREATE TRIGGER payment_ledger_no_truncate BEFORE TRUNCATE ON payment_ledger
      FOR EACH STATEMENT EXECUTE FUNCTION payment_ledger_immutable();
  END IF;
END $$;

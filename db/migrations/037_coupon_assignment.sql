-- =============================================================================
-- Module 22: a coupon can be "given to" one advocate (plans/22-coupon-lists.md).
-- Additive only and safe to run twice. Existing coupons stay unassigned.
-- =============================================================================
ALTER TABLE coupons
  ADD COLUMN IF NOT EXISTS assigned_to_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS coupons_assigned_idx ON coupons (assigned_to_user_id)
  WHERE assigned_to_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS coupon_redemptions_created_idx ON coupon_redemptions (created_at DESC, id DESC);

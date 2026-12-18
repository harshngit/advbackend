-- =============================================================================
-- Module 15d-1: credits wallet + ledger (plans/15d-open-requests.md).
-- Additive only and safe to run twice. No prices, purchases or payments here: credits are not sold
-- until a lawyer confirms the Bar Council rules allow it.
-- =============================================================================

CREATE TABLE IF NOT EXISTS credit_accounts (
  advocate_id  uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance      integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- One row per movement, never changed. advocate_id has NO foreign key on purpose: after an account
-- purge the rows stay, with an id that leads to nobody (and the starting credits of an enrolment
-- number are never given again).
CREATE TABLE IF NOT EXISTS credit_ledger (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id    uuid NOT NULL,
  delta          integer NOT NULL CHECK (delta <> 0),
  balance_after  integer NOT NULL CHECK (balance_after >= 0),
  kind           text NOT NULL CHECK (kind IN
                   ('starting', 'purchase', 'accept', 'refund', 'admin_adjust', 'purchase_reversal')),
  ref_type       text,
  ref_id         uuid,
  op_key         text NOT NULL UNIQUE,               -- each movement happens at most once
  note           text CHECK (char_length(note) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS credit_ledger_advocate_idx
  ON credit_ledger (advocate_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION credit_ledger_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'credit_ledger rows are never changed or deleted: add a correcting row';
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'credit_ledger_no_change') THEN
    CREATE TRIGGER credit_ledger_no_change BEFORE UPDATE OR DELETE ON credit_ledger
      FOR EACH ROW EXECUTE FUNCTION credit_ledger_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'credit_ledger_no_truncate') THEN
    CREATE TRIGGER credit_ledger_no_truncate BEFORE TRUNCATE ON credit_ledger
      FOR EACH STATEMENT EXECUTE FUNCTION credit_ledger_immutable();
  END IF;
END $$;

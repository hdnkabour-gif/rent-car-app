-- Explicit physical opening balance, never a payment, expense or revenue. Additive only.
CREATE TABLE cash_openings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  business_date date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 10000000000),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  opened_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  opened_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (branch_id, business_date)
);
CREATE TRIGGER cash_openings_append_only BEFORE UPDATE OR DELETE ON cash_openings FOR EACH ROW EXECUTE FUNCTION block_mutation();
CREATE TRIGGER cash_openings_no_truncate BEFORE TRUNCATE ON cash_openings FOR EACH STATEMENT EXECUTE FUNCTION forbid_delete();
-- NULL on legacy closures is intentional: never invent past opening amounts.
ALTER TABLE cash_closings ADD COLUMN opening_cash_cents bigint CHECK (opening_cash_cents BETWEEN 0 AND 10000000000);

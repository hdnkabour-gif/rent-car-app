-- Continuous cash, separate from the revenue ledger. No historical backfill.
CREATE TABLE cash_review_settings (
  id bigserial PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  cadence text NOT NULL CHECK (cadence IN ('daily','weekly','monthly','manual')),
  changed_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  changed_at timestamptz NOT NULL DEFAULT now(),
  business_date date NOT NULL DEFAULT (now() AT TIME ZONE 'Africa/Casablanca')::date
);
CREATE INDEX cash_review_settings_branch_idx ON cash_review_settings(branch_id,business_date DESC,id DESC);
CREATE TRIGGER cash_review_settings_append_only BEFORE UPDATE OR DELETE ON cash_review_settings FOR EACH ROW EXECUTE FUNCTION block_mutation();
CREATE TRIGGER cash_review_settings_no_truncate BEFORE TRUNCATE ON cash_review_settings FOR EACH STATEMENT EXECUTE FUNCTION forbid_delete();
-- A prior closing without an explicit starting balance is not evidence of a known continuous balance.
ALTER TABLE cash_closings ADD COLUMN balance_known boolean;
-- A carried ledger balance can be negative (unexplained shortfall), unlike a physical opening count.
ALTER TABLE cash_closings DROP CONSTRAINT cash_closings_opening_cash_cents_check;
ALTER TABLE cash_closings ADD CONSTRAINT cash_closings_opening_safe CHECK (opening_cash_cents BETWEEN -9007199254740991 AND 9007199254740991);
-- Cash-only adjustments: never payment, deposit liability, income or expense.
CREATE TABLE cash_adjustments (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  business_date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('deposit','withdrawal','variance')),
  signed_cents bigint NOT NULL CHECK (signed_cents BETWEEN -10000000000 AND 10000000000 AND signed_cents <> 0),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 500),
  closing_id uuid UNIQUE REFERENCES cash_closings(id) ON DELETE RESTRICT,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind='variance') = (closing_id IS NOT NULL)),
  CHECK (kind <> 'deposit' OR signed_cents > 0),
  CHECK (kind <> 'withdrawal' OR signed_cents < 0)
);
CREATE INDEX cash_adjustments_branch_day_idx ON cash_adjustments(branch_id,business_date);
CREATE TRIGGER cash_adjustments_append_only BEFORE UPDATE OR DELETE ON cash_adjustments FOR EACH ROW EXECUTE FUNCTION block_mutation();
CREATE TRIGGER cash_adjustments_no_truncate BEFORE TRUNCATE ON cash_adjustments FOR EACH STATEMENT EXECUTE FUNCTION forbid_delete();

-- Explicit same-day manager recounts; old counts remain immutable and have no
-- invented revision. A root is unique per branch/day, and each count has at most
-- one successor in its own branch/day. A new count must never rewrite an old one.
ALTER TABLE cash_closings ADD COLUMN supersedes_id uuid;
ALTER TABLE cash_closings ADD COLUMN ledger_revision text CHECK (ledger_revision ~ '^[0-9a-f]{64}$');
ALTER TABLE cash_closings ADD CONSTRAINT cash_closings_identity_scope UNIQUE(id,branch_id,business_date);
ALTER TABLE cash_closings ADD CONSTRAINT cash_closings_previous_scope FOREIGN KEY(supersedes_id,branch_id,business_date)
  REFERENCES cash_closings(id,branch_id,business_date) ON DELETE RESTRICT;
ALTER TABLE cash_closings ADD CONSTRAINT cash_closings_not_self CHECK(supersedes_id IS NULL OR (supersedes_id<>id AND ledger_revision IS NOT NULL AND notes IS NOT NULL AND length(btrim(notes))>=3));
ALTER TABLE cash_closings DROP CONSTRAINT cash_closings_branch_id_business_date_key;
CREATE UNIQUE INDEX cash_closings_one_root ON cash_closings(branch_id,business_date) WHERE supersedes_id IS NULL;
CREATE UNIQUE INDEX cash_closings_one_successor ON cash_closings(supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE INDEX cash_closings_branch_history ON cash_closings(branch_id,business_date DESC);

-- Reject a successor whose predecessor is not already present. The self FK alone
-- is insufficient for a cyclic multi-row INSERT. The API normally owns this lock.
CREATE FUNCTION guard_cash_count_chain() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('cash-continuity:' || NEW.branch_id::text));
  IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM cash_closings c WHERE c.id=NEW.supersedes_id AND c.branch_id=NEW.branch_id AND c.business_date=NEW.business_date
  ) THEN
    RAISE EXCEPTION 'Cash count predecessor must already exist in the same branch and day' USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER cash_count_chain_guard BEFORE INSERT ON cash_closings FOR EACH ROW EXECUTE FUNCTION guard_cash_count_chain();

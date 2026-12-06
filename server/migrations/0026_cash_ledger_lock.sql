-- Physical cash reviews already take the exclusive transaction-level lock with
-- this key in cash.ts. Make every insert into either immutable financial ledger
-- take its shared counterpart, including refunds, reversals and maintenance.
-- Ordinary ledger writers can coexist; only a physical review/settlement waits.
-- No historical rows, privileges or business amounts are changed.
CREATE FUNCTION lock_cash_ledger_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext('cash-continuity:' || NEW.branch_id::text));
  RETURN NEW;
END;
$$;
CREATE TRIGGER cash_ledger_payment_lock BEFORE INSERT ON payments
FOR EACH ROW EXECUTE FUNCTION lock_cash_ledger_write();
CREATE TRIGGER cash_ledger_expense_lock BEFORE INSERT ON expenses
FOR EACH ROW EXECUTE FUNCTION lock_cash_ledger_write();

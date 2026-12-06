-- Existing historical/checkout entries deliberately keep NULL.
-- No backfill, deletion, or amount/reference-based deduplication.
ALTER TABLE payments ADD COLUMN operation_id uuid;
CREATE UNIQUE INDEX payments_contract_operation_unique
  ON payments(contract_id, operation_id) WHERE operation_id IS NOT NULL;

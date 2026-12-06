-- Legacy records keep NULL operation metadata; no historic rows are rewritten.
ALTER TABLE maintenance_records ADD COLUMN operation_id uuid;
ALTER TABLE maintenance_records ADD COLUMN operation_hash text;
ALTER TABLE maintenance_records ADD COLUMN operation_branch_id uuid REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE maintenance_records ADD CONSTRAINT maintenance_operation_pair CHECK (
  (operation_id IS NULL AND operation_hash IS NULL AND operation_branch_id IS NULL)
  OR (operation_id IS NOT NULL AND operation_hash IS NOT NULL AND operation_branch_id IS NOT NULL AND operation_hash ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX maintenance_operation_unique ON maintenance_records(operation_id) WHERE operation_id IS NOT NULL;

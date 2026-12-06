-- Keep historic expense and maintenance-created entries unchanged.
ALTER TABLE expenses ADD COLUMN operation_id uuid;
ALTER TABLE expenses ADD COLUMN operation_hash text;
ALTER TABLE expenses ADD CONSTRAINT expenses_operation_pair CHECK (
  (operation_id IS NULL AND operation_hash IS NULL) OR
  (operation_id IS NOT NULL AND operation_hash IS NOT NULL AND operation_hash ~ '^[0-9a-f]{64}$' AND kind='expense')
);
CREATE UNIQUE INDEX expenses_operation_unique ON expenses(operation_id) WHERE operation_id IS NOT NULL;

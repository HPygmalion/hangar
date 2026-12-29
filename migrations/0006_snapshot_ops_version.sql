ALTER TABLE sources ADD COLUMN snapshot_ops_version INTEGER NOT NULL DEFAULT 1;
UPDATE sources SET snapshot_ops_version = ops_version;

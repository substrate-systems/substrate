-- Migration 0100 (Exomem make-cloud-cells-operator-resistant, task 1.5): what cellctl's own
-- listings observed after a cell was deleted. scripts/exomem-cloud-grants.sql gives exomem_cellctl
-- UPDATE on exactly these three. The owner status reads them with keys_expire_at.
--
-- backup_hidden_at: the newest hide marker under the cell's prefix, recorded at the first listing
--   that shows no current file in either the backup or the media bucket. A locked-bucket cell's
--   expiry window counts from it.
-- backup_absent_at: the first listing that shows no file version and no hide marker under the
--   cell's prefix in either bucket, hidden versions included.
-- node_snapshots_cleared_at: the first time the cluster listed no node-local datastore snapshot
--   taken before the cell's last live key.
--
-- NULL means not observed yet, never "absent". The owner status reports the cell's platform
-- copies expired only once keys_expire_at has passed and both of the last two are set.
ALTER TABLE exomem_cloud_cells
  ADD COLUMN backup_hidden_at timestamptz,
  ADD COLUMN backup_absent_at timestamptz,
  ADD COLUMN node_snapshots_cleared_at timestamptz,
  -- The snapshot check compares against the last live key, so it means nothing without one.
  ADD CONSTRAINT exomem_cloud_cells_node_snapshots_check CHECK (
    node_snapshots_cleared_at IS NULL OR last_live_key_destroyed_at IS NOT NULL
  );

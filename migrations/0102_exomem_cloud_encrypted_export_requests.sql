ALTER TABLE exomem_cloud_cells ADD COLUMN encrypted_exports_enrolled_at timestamptz;

ALTER TABLE exomem_cloud_exports ADD COLUMN recipient text;
ALTER TABLE exomem_cloud_exports ADD CONSTRAINT exomem_encrypted_export_has_grant
  CHECK (recipient IS NULL OR operation_grant IS NOT NULL);

-- Controller observations cannot make a protected request inactive. The
-- protected lifecycle must supersede it before another request can open.
DROP INDEX exomem_cloud_exports_open_cell_idx;
CREATE UNIQUE INDEX exomem_cloud_exports_open_cell_idx ON exomem_cloud_exports (cell_id)
  WHERE requested_state = 'requested'
    AND (recipient IS NOT NULL OR observed_state IS NULL OR observed_state = 'packing');

CREATE TABLE exomem_cloud_restore_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cell_id text NOT NULL REFERENCES exomem_cloud_cells(cell_id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  cell_generation bigint NOT NULL CHECK (cell_generation > 0),
  source jsonb NOT NULL CHECK (jsonb_typeof(source) = 'object'),
  destination jsonb NOT NULL CHECK (jsonb_typeof(destination) = 'object'),
  operator_digest bytea NOT NULL CHECK (octet_length(operator_digest) = 32),
  preview_expires_at timestamptz NOT NULL,
  confirmed_at timestamptz CHECK (confirmed_at < preview_expires_at)
);

CREATE INDEX exomem_cloud_restore_requests_cell_idx ON exomem_cloud_restore_requests (cell_id);
CREATE INDEX exomem_cloud_restore_requests_tenant_idx ON exomem_cloud_restore_requests (tenant_id);

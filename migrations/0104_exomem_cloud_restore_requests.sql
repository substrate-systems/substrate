CREATE TABLE exomem_cloud_restore_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cell_id text NOT NULL REFERENCES exomem_cloud_cells(cell_id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  cell_generation bigint NOT NULL CHECK (cell_generation > 0),
  source jsonb NOT NULL CHECK (jsonb_typeof(source) = 'object'),
  destination jsonb NOT NULL CHECK (jsonb_typeof(destination) = 'object'),
  operator_digest bytea NOT NULL CHECK (octet_length(operator_digest) = 32),
  preview_expires_at timestamptz NOT NULL,
  confirmed_at timestamptz CHECK (confirmed_at < preview_expires_at),
  retired_at timestamptz
);

CREATE UNIQUE INDEX exomem_cloud_restore_requests_pending_idx
  ON exomem_cloud_restore_requests (cell_id) WHERE retired_at IS NULL;
CREATE INDEX exomem_cloud_restore_requests_cell_idx ON exomem_cloud_restore_requests (cell_id);
CREATE INDEX exomem_cloud_restore_requests_tenant_idx ON exomem_cloud_restore_requests (tenant_id);
CREATE INDEX exomem_cloud_restore_requests_preview_expiry_idx
  ON exomem_cloud_restore_requests (preview_expires_at, id) WHERE confirmed_at IS NULL;

DO $migration$
DECLARE
  target_schema text := current_schema();
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_prune_restore_previews() RETURNS integer
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
    AS $body$
      WITH expired AS (
        SELECT id FROM %1$I.exomem_cloud_restore_requests
        WHERE confirmed_at IS NULL AND preview_expires_at <= statement_timestamp()
        ORDER BY preview_expires_at, id
        LIMIT 100 FOR UPDATE SKIP LOCKED
      ), pruned AS (
        DELETE FROM %1$I.exomem_cloud_restore_requests AS restore
        USING expired WHERE restore.id = expired.id AND restore.confirmed_at IS NULL
        RETURNING restore.id
      )
      SELECT count(*)::integer FROM pruned;
    $body$;
  $definition$, target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_prune_restore_previews() FROM PUBLIC', target_schema);
END;
$migration$;

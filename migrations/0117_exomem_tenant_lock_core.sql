-- Tenant-lock control-plane core (make-cloud-cells-operator-resistant D3, task 5.19 and the
-- first-statement part of task 5.12). Dark launch: no route or behaviour uses these tables unless
-- EXOMEM_TENANT_LOCK is on. This file intentionally changes the shared cloud-cell schema; keep the
-- companion controller fixture in step when that repository takes this change.

ALTER TABLE exomem_cloud_cells
  ADD COLUMN rekey_new_cell_id text REFERENCES exomem_cloud_cells(cell_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  ADD COLUMN rekey_prior_state text CHECK (rekey_prior_state IN ('running', 'read_only', 'stopped')),
  ADD COLUMN rekey_retry_at timestamptz;

ALTER TABLE exomem_cloud_cells
  ADD CONSTRAINT exomem_cloud_cells_rekey_marker_check CHECK (
    (rekey_new_cell_id IS NULL) = (rekey_prior_state IS NULL)
    AND (rekey_new_cell_id IS NULL OR desired_state IN ('read_only', 'deleted'))
    AND (rekey_new_cell_id IS NULL OR rekey_new_cell_id <> cell_id)
    AND (rekey_new_cell_id IS NULL OR rekey_retry_at IS NOT NULL)
  );

DROP INDEX exomem_cloud_cells_tenant_active_idx;
CREATE UNIQUE INDEX exomem_cloud_cells_tenant_active_idx
  ON exomem_cloud_cells (tenant_id)
  WHERE desired_state <> 'deleted' AND rekey_new_cell_id IS NULL;
CREATE UNIQUE INDEX exomem_cloud_cells_tenant_rekey_idx
  ON exomem_cloud_cells (tenant_id)
  WHERE desired_state <> 'deleted' AND rekey_new_cell_id IS NOT NULL;

CREATE FUNCTION exomem_cloud_active_cell_id(p_tenant_id uuid)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT cell.cell_id
  FROM exomem_cloud_cells AS cell
  WHERE cell.tenant_id = p_tenant_id
    AND cell.desired_state <> 'deleted'
    AND (
      (cell.rekey_new_cell_id IS NOT NULL AND cell.desired_state = 'read_only')
      OR cell.rekey_new_cell_id IS NULL
    )
  ORDER BY (cell.rekey_new_cell_id IS NOT NULL) DESC, cell.cell_id
  LIMIT 1
$$;

CREATE TABLE exomem_tenant_lock_keys (
  cell_id text PRIMARY KEY REFERENCES exomem_cloud_cells(cell_id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  ceremony_public_key bytea CHECK (octet_length(ceremony_public_key) = 32),
  ceremony_key_registered_at timestamptz,
  mode_statement_generation bigint NOT NULL DEFAULT 0 CHECK (mode_statement_generation >= 0),
  first_tenant_locked_statement_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((ceremony_public_key IS NULL) = (ceremony_key_registered_at IS NULL)),
  CHECK ((mode_statement_generation = 0) = (first_tenant_locked_statement_at IS NULL))
);
CREATE INDEX exomem_tenant_lock_keys_tenant_idx ON exomem_tenant_lock_keys (tenant_id);

CREATE TABLE exomem_tenant_lock_challenges (
  challenge_digest bytea PRIMARY KEY CHECK (octet_length(challenge_digest) = 32),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES exomem_sessions(id) ON DELETE CASCADE,
  cell_id text NOT NULL REFERENCES exomem_cloud_cells(cell_id) ON DELETE CASCADE,
  operation text NOT NULL,
  argument_hash bytea NOT NULL CHECK (octet_length(argument_hash) = 32),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX exomem_tenant_lock_challenges_tenant_idx
  ON exomem_tenant_lock_challenges (tenant_id, cell_id, expires_at);

ALTER TABLE exomem_cloud_restore_requests
  ADD COLUMN cancelled_at timestamptz,
  ADD CONSTRAINT exomem_restore_request_remains_cancelled CHECK (
    cancelled_at IS NULL OR retired_at IS NOT NULL AND retired_at = cancelled_at
  );

-- Which provider volume a storage binding names. A restore writer fence carries a binding ID, and this
-- record is what the protected executor expects the worker's mount to be. Only the executor role reads
-- or writes it, from the provider-owned objects it reads itself (the volume reached through the cell's
-- claim, and TopoLVM's physical volume UUID): the controller never supplies any of it.
-- A binding advances only when the platform replaces the cell's volume. Desired-state generation,
-- resizes and image updates keep the same binding.
CREATE TABLE exomem_cloud_storage_bindings (
  storage_binding_id uuid PRIMARY KEY,
  cell_id text NOT NULL,
  previous_binding_id uuid,
  replacement_binding_id uuid,
  -- The closed set of providers whose volume identity the executor reads from the Kubernetes API.
  provider text NOT NULL CHECK (provider IN ('topolvm', 'hetzner')),
  -- The CSI handle of the volume the binding was created from. For Hetzner it is the provider volume ID.
  csi_volume_handle text NOT NULL CHECK (length(csi_volume_handle) BETWEEN 1 AND 256),
  -- TopoLVM's physical logical-volume UUID, and the physical UUIDs of its snapshot and clone origins, nearest first.
  physical_uuid text,
  lineage text[] NOT NULL DEFAULT '{}' CHECK (cardinality(lineage) <= 8),
  namespace_uid uuid NOT NULL,
  claim_uid uuid NOT NULL,
  volume_uid uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  superseded_at timestamptz,
  CONSTRAINT exomem_storage_binding_provider_identity CHECK (
    (provider = 'topolvm') = (physical_uuid IS NOT NULL) AND
    (provider = 'topolvm' OR cardinality(lineage) = 0)
  ),
  CONSTRAINT exomem_storage_binding_superseded_together CHECK (
    (replacement_binding_id IS NULL) = (superseded_at IS NULL)
  ),
  UNIQUE (storage_binding_id, cell_id),
  UNIQUE (previous_binding_id, storage_binding_id),
  -- A successor belongs to the same cell as the binding it replaces.
  FOREIGN KEY (previous_binding_id, cell_id)
    REFERENCES exomem_cloud_storage_bindings (storage_binding_id, cell_id),
  -- The old binding and its exact successor must commit together.
  FOREIGN KEY (storage_binding_id, replacement_binding_id)
    REFERENCES exomem_cloud_storage_bindings (previous_binding_id, storage_binding_id)
    DEFERRABLE INITIALLY DEFERRED
);

-- One current binding per cell, and no provider volume current for two cells.
CREATE UNIQUE INDEX exomem_cloud_storage_bindings_current_cell_idx
  ON exomem_cloud_storage_bindings (cell_id) WHERE replacement_binding_id IS NULL;
CREATE UNIQUE INDEX exomem_cloud_storage_bindings_current_volume_idx
  ON exomem_cloud_storage_bindings (provider, csi_volume_handle) WHERE replacement_binding_id IS NULL;
CREATE UNIQUE INDEX exomem_cloud_storage_bindings_current_physical_idx
  ON exomem_cloud_storage_bindings (physical_uuid) WHERE replacement_binding_id IS NULL AND physical_uuid IS NOT NULL;

CREATE FUNCTION exomem_cloud_protect_storage_binding() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.storage_binding_id IS DISTINCT FROM OLD.storage_binding_id
     OR NEW.cell_id IS DISTINCT FROM OLD.cell_id
     OR NEW.previous_binding_id IS DISTINCT FROM OLD.previous_binding_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.csi_volume_handle IS DISTINCT FROM OLD.csi_volume_handle
     OR NEW.physical_uuid IS DISTINCT FROM OLD.physical_uuid
     OR NEW.lineage IS DISTINCT FROM OLD.lineage
     OR NEW.namespace_uid IS DISTINCT FROM OLD.namespace_uid
     OR NEW.claim_uid IS DISTINCT FROM OLD.claim_uid
     OR NEW.volume_uid IS DISTINCT FROM OLD.volume_uid
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.replacement_binding_id IS NOT NULL AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'a protected storage binding cannot change recorded identity' USING ERRCODE = '23514';
  END IF;
  IF OLD.replacement_binding_id IS NULL AND NEW.replacement_binding_id IS NOT NULL THEN
    NEW.superseded_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_cloud_protect_storage_binding_trigger
BEFORE UPDATE ON exomem_cloud_storage_bindings
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_protect_storage_binding();

REVOKE ALL ON exomem_cloud_storage_bindings FROM PUBLIC;
DO $$
BEGIN
  -- The schema's default privileges may have granted existing runtime roles access on creation.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    REVOKE ALL ON exomem_cloud_storage_bindings FROM substrate_app;
  END IF;
END;
$$;

CREATE TABLE exomem_cloud_writer_fences (
  writer_id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL,
  previous_writer_id uuid REFERENCES exomem_cloud_writer_fences (writer_id),
  replacement_writer_id uuid,
  cell_id text NOT NULL,
  fence_generation bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  -- The protected executor implements this closed set of writer operations.
  operation text NOT NULL CHECK (operation IN ('restore', 'restore_undo', 'import', 'export')),
  manual_restore boolean NOT NULL DEFAULT false CHECK (NOT manual_restore OR operation IN ('restore', 'restore_undo')),
  storage_binding_id uuid NOT NULL,
  undo_evidence_id uuid UNIQUE,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  permit_until timestamptz NOT NULL CHECK (permit_until > opened_at),
  worker_pod_uid uuid,
  worker_account_uid uuid,
  grant_id uuid,
  grant_process_nonce uuid,
  grant_receipt text,
  grant_consumed_at timestamptz,
  unmount_evidence_id uuid,
  closed_at timestamptz,
  CONSTRAINT exomem_writer_fence_worker_complete CHECK (
    (worker_pod_uid IS NULL) = (worker_account_uid IS NULL)
  ),
  CONSTRAINT exomem_writer_fence_undo_authority CHECK (
    (operation = 'restore_undo') = (undo_evidence_id IS NOT NULL) AND
    (operation <> 'restore_undo' OR previous_writer_id IS NOT NULL)
  ),
  CONSTRAINT exomem_writer_fence_grant_complete CHECK (
    (grant_id IS NULL) = (grant_process_nonce IS NULL) AND
    (grant_id IS NULL) = (grant_receipt IS NULL) AND
    (grant_id IS NULL) = (grant_consumed_at IS NULL) AND
    (grant_id IS NULL OR worker_pod_uid IS NOT NULL AND grant_consumed_at < permit_until) AND
    (grant_receipt IS NULL OR length(grant_receipt) BETWEEN 1 AND 16384)
  ),
  CONSTRAINT exomem_writer_fence_close_after_unmount CHECK (
    (closed_at IS NULL) = (unmount_evidence_id IS NULL) AND
    (replacement_writer_id IS NULL OR closed_at IS NOT NULL) AND
    (closed_at IS NULL OR closed_at >= COALESCE(grant_consumed_at, opened_at))
  ),
  UNIQUE (previous_writer_id, writer_id),
  -- A fence names a binding of its own cell, so the journal cannot hold another cell's volume.
  FOREIGN KEY (storage_binding_id, cell_id)
    REFERENCES exomem_cloud_storage_bindings (storage_binding_id, cell_id),
  -- The old close and its exact successor must commit together.
  FOREIGN KEY (writer_id, replacement_writer_id)
    REFERENCES exomem_cloud_writer_fences (previous_writer_id, writer_id)
    DEFERRABLE INITIALLY DEFERRED
);

-- An expired grant stops new writes. Only observed unmount frees the writer slot.
CREATE UNIQUE INDEX exomem_cloud_writer_fences_active_cell_idx
  ON exomem_cloud_writer_fences (cell_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX exomem_cloud_writer_fences_first_writer_idx
  ON exomem_cloud_writer_fences (attempt_id) WHERE previous_writer_id IS NULL;
CREATE UNIQUE INDEX exomem_cloud_writer_fences_grant_idx
  ON exomem_cloud_writer_fences (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX exomem_cloud_writer_fences_consumption_idx
  ON exomem_cloud_writer_fences (attempt_id) WHERE grant_consumed_at IS NOT NULL;

CREATE FUNCTION exomem_cloud_protect_writer_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.writer_id IS DISTINCT FROM OLD.writer_id
     OR NEW.attempt_id IS DISTINCT FROM OLD.attempt_id
     OR NEW.previous_writer_id IS DISTINCT FROM OLD.previous_writer_id
     OR NEW.cell_id IS DISTINCT FROM OLD.cell_id
     OR NEW.fence_generation IS DISTINCT FROM OLD.fence_generation
     OR NEW.operation IS DISTINCT FROM OLD.operation
     OR NEW.manual_restore IS DISTINCT FROM OLD.manual_restore
     OR NEW.storage_binding_id IS DISTINCT FROM OLD.storage_binding_id
     OR NEW.undo_evidence_id IS DISTINCT FROM OLD.undo_evidence_id
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR NEW.permit_until IS DISTINCT FROM OLD.permit_until
     OR (OLD.worker_pod_uid IS NOT NULL AND (
       NEW.worker_pod_uid IS DISTINCT FROM OLD.worker_pod_uid
       OR NEW.worker_account_uid IS DISTINCT FROM OLD.worker_account_uid))
     OR (OLD.grant_id IS NOT NULL AND (
       NEW.grant_id IS DISTINCT FROM OLD.grant_id
       OR NEW.grant_process_nonce IS DISTINCT FROM OLD.grant_process_nonce
       OR NEW.grant_receipt IS DISTINCT FROM OLD.grant_receipt
       OR NEW.grant_consumed_at IS DISTINCT FROM OLD.grant_consumed_at))
     OR (OLD.closed_at IS NOT NULL AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'a protected writer fence cannot change recorded authority' USING ERRCODE = '23514';
  END IF;
  IF OLD.worker_pod_uid IS NULL AND NEW.worker_pod_uid IS NOT NULL
     AND NEW.permit_until <= clock_timestamp() THEN
    RETURN NULL;
  END IF;
  IF OLD.grant_id IS NULL AND NEW.grant_id IS NOT NULL THEN
    -- Check time after the row is locked, even if the request arrived before expiry.
    NEW.grant_consumed_at := clock_timestamp();
    IF NEW.grant_consumed_at >= NEW.permit_until THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_cloud_protect_writer_fence_trigger
BEFORE UPDATE ON exomem_cloud_writer_fences
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_protect_writer_fence();

REVOKE ALL ON exomem_cloud_writer_fences FROM PUBLIC;
DO $$
DECLARE
  target_schema text := current_schema();
BEGIN
  -- The schema's default privileges may have granted existing runtime roles access on creation.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    REVOKE ALL ON exomem_cloud_writer_fences FROM substrate_app;
  END IF;

  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_confirm_manual_writer_authority() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
    BEGIN
      IF TG_OP = 'INSERT' AND NEW.previous_writer_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM %1$I.exomem_cloud_writer_fences
        WHERE writer_id = NEW.previous_writer_id AND attempt_id = NEW.attempt_id AND cell_id = NEW.cell_id
          AND (operation = NEW.operation OR (
            operation = 'restore' AND NEW.operation = 'restore_undo' AND EXISTS (
              SELECT 1 FROM %1$I.exomem_cloud_writer_fences
              WHERE attempt_id = NEW.attempt_id AND operation = 'restore' AND grant_consumed_at IS NOT NULL
            )
          ))
          AND manual_restore = NEW.manual_restore AND closed_at IS NOT NULL
          AND replacement_writer_id = NEW.writer_id
      ) THEN
        RETURN NULL;
      END IF;
      IF NOT NEW.manual_restore THEN
        IF EXISTS (SELECT 1 FROM %1$I.exomem_cloud_restore_requests WHERE id = NEW.attempt_id) THEN
          RETURN NULL;
        END IF;
        RETURN NEW;
      END IF;
      IF TG_OP = 'UPDATE' THEN
        IF OLD.grant_id IS NOT NULL OR NEW.grant_id IS NULL THEN RETURN NEW; END IF;
      END IF;
      -- Serialize cancellation and first consumption on the confirmed request.
      PERFORM 1 FROM %1$I.exomem_cloud_restore_requests
      WHERE id = NEW.attempt_id AND cell_id = NEW.cell_id
        AND confirmed_at IS NOT NULL AND cancelled_at IS NULL
        AND (NEW.operation = 'restore_undo' OR (
          -- The preview deadline ends eligibility to start; the fence's permit, the restore Job's deadline, bounds the run.
          retired_at IS NULL AND preview_expires_at > clock_timestamp()
        ))
      FOR SHARE NOWAIT;
      IF NOT FOUND THEN RETURN NULL; END IF;
      RETURN NEW;
    END;
    $body$;
  $definition$, target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_confirm_manual_writer_authority() FROM PUBLIC', target_schema);

  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_cancel_manual_writer_authority() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
    BEGIN
      IF OLD.cancelled_at IS NOT NULL THEN
        IF NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
          RAISE EXCEPTION 'a restore request cancellation is permanent' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.cancelled_at IS NULL THEN
        IF OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM %1$I.exomem_cloud_writer_fences
          WHERE cell_id = NEW.cell_id AND attempt_id = NEW.id AND manual_restore AND closed_at IS NULL
        ) THEN
          RETURN NULL;
        END IF;
        RETURN NEW;
      END IF;
      IF EXISTS (
        SELECT 1 FROM %1$I.exomem_cloud_writer_fences
        WHERE attempt_id = NEW.id AND manual_restore AND grant_consumed_at IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'the restore writer already holds permission' USING ERRCODE = 'P0101';
      END IF;
      IF OLD.retired_at IS NOT NULL THEN RETURN NULL; END IF;
      NEW.cancelled_at := clock_timestamp();
      NEW.retired_at := NEW.cancelled_at;
      RETURN NEW;
    END;
    $body$;
  $definition$, target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_cancel_manual_writer_authority() FROM PUBLIC', target_schema);

  -- Substrate signs a restore permission without any access to the journal: this returns what it
  -- signs, and only when the journal holds this exact worker for a confirmed, current restore.
  -- The consume trigger above stays the authority, because cancellation can still win after this read.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_read_restore_permission_basis(
      p_writer_id uuid, p_fence_generation bigint, p_cell_id text, p_attempt_id uuid,
      p_pod_uid uuid, p_account_uid uuid, p_storage_binding_id uuid
    ) RETURNS TABLE (tenant_id uuid, source jsonb, destination jsonb, permit_until_epoch double precision)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $body$
      SELECT request.tenant_id, request.source, request.destination,
             extract(epoch FROM fence.permit_until)::double precision
      FROM %1$I.exomem_cloud_writer_fences AS fence
      JOIN %1$I.exomem_cloud_restore_requests AS request
        ON request.id = fence.attempt_id AND request.cell_id = fence.cell_id
      -- The operator confirmed a destination; the fence names the storage binding the worker mounts.
      -- Sign only when they are the same volume, so the confirmation binds what the worker writes.
      JOIN %1$I.exomem_cloud_storage_bindings AS binding
        ON binding.storage_binding_id = fence.storage_binding_id AND binding.cell_id = fence.cell_id
      WHERE fence.writer_id = p_writer_id AND fence.fence_generation = p_fence_generation
        AND fence.cell_id = p_cell_id AND fence.attempt_id = p_attempt_id
        AND fence.operation = 'restore' AND fence.manual_restore
        AND fence.closed_at IS NULL AND fence.permit_until > clock_timestamp()
        AND fence.worker_pod_uid = p_pod_uid AND fence.worker_account_uid = p_account_uid
        AND fence.storage_binding_id = p_storage_binding_id AND fence.grant_id IS NULL
        AND request.confirmed_at IS NOT NULL AND request.cancelled_at IS NULL
        AND request.retired_at IS NULL AND request.preview_expires_at > clock_timestamp()
        AND binding.superseded_at IS NULL
        AND binding.namespace_uid::text = lower(request.destination->>'namespace_uid')
        AND binding.claim_uid::text = lower(request.destination->>'claim_uid')
        AND binding.volume_uid::text = lower(request.destination->>'volume_uid')
        AND binding.csi_volume_handle = request.destination->>'csi_volume_handle'
    $body$;
  $definition$, target_schema);
  EXECUTE format(
    'REVOKE ALL ON FUNCTION %I.exomem_read_restore_permission_basis(uuid, bigint, text, uuid, uuid, uuid, uuid) FROM PUBLIC',
    target_schema
  );
END;
$$;

CREATE TRIGGER exomem_cloud_confirm_manual_writer_trigger
BEFORE INSERT OR UPDATE OF grant_id ON exomem_cloud_writer_fences
FOR EACH ROW EXECUTE FUNCTION exomem_confirm_manual_writer_authority();

CREATE TRIGGER exomem_cloud_cancel_manual_writer_trigger
BEFORE UPDATE OF cancelled_at, retired_at ON exomem_cloud_restore_requests
FOR EACH ROW EXECUTE FUNCTION exomem_cancel_manual_writer_authority();

-- An enrolled cell and a protected import name a binding of their own cell. A cell with no binding
-- (a NULL column) is not enrolled, and the FK then does not apply.
ALTER TABLE exomem_cloud_cells
  ADD FOREIGN KEY (import_storage_binding_id, cell_id)
    REFERENCES exomem_cloud_storage_bindings (storage_binding_id, cell_id);
ALTER TABLE exomem_cloud_imports
  ADD FOREIGN KEY (import_storage_binding_id, cell_id)
    REFERENCES exomem_cloud_storage_bindings (storage_binding_id, cell_id);

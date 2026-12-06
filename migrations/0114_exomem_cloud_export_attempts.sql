-- Migration 0114: the protected executor's record of one protected export attempt.
--
-- An export that names a `recipient` is packed by three cell Jobs (pause, upload, pack) but published
-- by the protected executor alone: it checks what each Job mounted, completes the multipart upload from
-- the pack's authenticated seal, and records the one object version that the pack's readback verified.
-- The controller (`exomem_cellctl`) keeps writing its own observations on the export row. After
-- publication those observations no longer decide what the owner sees; this row does.
--
-- One attempt per export: a supersede already opens a new export, and a failed legacy Job already fails
-- its export. Only the executor role writes this table, and Substrate only reads it
-- (scripts/exomem-cloud-grants.sql).

ALTER TABLE exomem_cloud_cells
  ADD COLUMN protected_exports_purged_at timestamptz,
  -- A stamp on a live cell would make the deletion wait finish before the executor removed anything.
  ADD CONSTRAINT exomem_cells_purge_stamp_follows_deletion CHECK (
    protected_exports_purged_at IS NULL OR desired_state = 'deleted'
  );

-- The executor's purge sweep finds the deleted, enrolled cells whose export objects it has not removed.
CREATE INDEX exomem_cloud_cells_unpurged_exports_idx
  ON exomem_cloud_cells (cell_id)
  WHERE desired_state = 'deleted' AND encrypted_exports_enrolled_at IS NOT NULL
    AND protected_exports_purged_at IS NULL;

CREATE TABLE exomem_cloud_export_attempts (
  export_id uuid PRIMARY KEY REFERENCES exomem_cloud_exports (export_id) ON DELETE RESTRICT,
  cell_id text NOT NULL,
  -- The storage binding the export was read from. Publication needs it still current.
  source_binding_id uuid NOT NULL,
  -- The export grant's own expiry: no phase may begin and nothing may publish at or after it.
  authority_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  -- Phase columns. Each moves from NULL to a value once, in the guard below.
  pause_pod_uid uuid,
  captured_at timestamptz,
  -- The chain behind the staging mount, as the executor read it from the Kubernetes API. The executor
  -- compares that chain's evidence, so this row records the identity without re-deciding which
  -- providers exist. Lengths only bound what the executor may write.
  staging_namespace_uid uuid,
  staging_claim_uid uuid,
  staging_volume_uid uuid,
  staging_provider text CHECK (length(staging_provider) BETWEEN 1 AND 64),
  staging_csi_volume_handle text CHECK (length(staging_csi_volume_handle) BETWEEN 1 AND 256),
  staging_physical_uuid text CHECK (length(staging_physical_uuid) BETWEEN 1 AND 256),
  upload_pod_uid uuid,
  upload_id text CHECK (length(upload_id) BETWEEN 1 AND 1024),
  pack_pod_uid uuid,
  sealed_bytes bigint CHECK (sealed_bytes > 0),
  -- SHA-256 is a fixed hexadecimal format, not content classification.
  sealed_sha256 text CHECK (sealed_sha256 ~ '^[a-f0-9]{64}$'),
  -- Ten thousand parts is the multipart limit that the storage protocol itself fixes.
  sealed_parts integer CHECK (sealed_parts BETWEEN 1 AND 10000),
  -- The literal "null" is the unversioned-object marker. A published export names a real version.
  version_id text CHECK (length(version_id) BETWEEN 1 AND 1024 AND version_id <> 'null'),
  completed_at timestamptz,

  -- Outcome columns, written in the same way.
  verified_at timestamptz,
  link_url text CHECK (length(link_url) BETWEEN 1 AND 4096),
  link_expires_at timestamptz,
  ended_at timestamptz,
  remote_removed_at timestamptz,

  CONSTRAINT exomem_export_attempt_expires_after_creation CHECK (authority_until > created_at),
  CONSTRAINT exomem_export_attempt_staging_identity_complete CHECK (
    (staging_namespace_uid IS NULL) = (staging_claim_uid IS NULL) AND
    (staging_namespace_uid IS NULL) = (staging_volume_uid IS NULL) AND
    (staging_namespace_uid IS NULL) = (staging_provider IS NULL) AND
    (staging_namespace_uid IS NULL) = (staging_csi_volume_handle IS NULL) AND
    (staging_namespace_uid IS NOT NULL OR staging_physical_uuid IS NULL)
  ),
  CONSTRAINT exomem_export_attempt_seal_complete CHECK (
    (sealed_bytes IS NULL) = (sealed_sha256 IS NULL) AND
    (sealed_bytes IS NULL) = (sealed_parts IS NULL)
  ),
  CONSTRAINT exomem_export_attempt_version_follows_seal CHECK (
    (version_id IS NULL) = (completed_at IS NULL) AND
    (version_id IS NULL OR sealed_bytes IS NOT NULL)
  ),
  -- Publication: the link is recorded with the verification, and only an attempt that went through
  -- every phase can carry one: the pause Pod captured, the staging mount's identity was recorded, the
  -- upload began and the pack Pod sealed a completed version. The upload Pod's own UID is not required:
  -- the upload id is the evidence that the upload phase ran.
  CONSTRAINT exomem_export_attempt_publication_complete CHECK (
    (verified_at IS NULL) = (link_url IS NULL) AND
    (verified_at IS NULL) = (link_expires_at IS NULL) AND
    (verified_at IS NULL OR (
      version_id IS NOT NULL AND captured_at IS NOT NULL AND pack_pod_uid IS NOT NULL
      AND pause_pod_uid IS NOT NULL AND staging_namespace_uid IS NOT NULL AND upload_id IS NOT NULL
      AND link_expires_at > verified_at
    ))
  ),
  -- Seven days is the longest a presigned link can live, and the staging object expires then too, so a
  -- longer window could outlive the object it names.
  CONSTRAINT exomem_export_attempt_link_within_staging CHECK (
    link_expires_at IS NULL OR link_expires_at <= verified_at + interval '7 days'
  ),
  CONSTRAINT exomem_export_attempt_removal_follows_end CHECK (
    remote_removed_at IS NULL OR ended_at IS NOT NULL
  ),
  -- A binding of another cell cannot be the source.
  FOREIGN KEY (source_binding_id, cell_id)
    REFERENCES exomem_cloud_storage_bindings (storage_binding_id, cell_id)
);

-- Each index serves one selector of the executor's sweeper, so each pass reads a bounded slice.
-- Unpublished attempts the grant window has closed on. A published attempt outlives the window.
CREATE INDEX exomem_cloud_export_attempts_open_idx
  ON exomem_cloud_export_attempts (authority_until)
  WHERE ended_at IS NULL AND verified_at IS NULL;
-- Published versions whose link has run out, or whose export a supersede replaced, and not yet removed.
CREATE INDEX exomem_cloud_export_attempts_published_idx
  ON exomem_cloud_export_attempts (link_expires_at)
  WHERE verified_at IS NOT NULL AND remote_removed_at IS NULL;
-- Ended attempts whose remote objects are still to remove.
CREATE INDEX exomem_cloud_export_attempts_unremoved_idx
  ON exomem_cloud_export_attempts (ended_at)
  WHERE ended_at IS NOT NULL AND remote_removed_at IS NULL;

REVOKE ALL ON exomem_cloud_export_attempts FROM PUBLIC;
DO $$
DECLARE
  target_schema text := current_schema();
BEGIN
  -- The schema's default privileges may have granted existing runtime roles access on creation.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    REVOKE ALL ON exomem_cloud_export_attempts FROM substrate_app;
  END IF;

  -- SECURITY DEFINER because the checks below lock the cell and export rows FOR SHARE, which needs UPDATE
  -- on them, and the executor holds only SELECT there. The path is pinned to pg_catalog and every
  -- relation below is schema-qualified, so a caller cannot redirect any name to a table of its own.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_cloud_export_attempt_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
    DECLARE
      cell_state text;
      export_cell text;
      export_recipient text;
      export_state text;
      binding_current boolean;
      publishing boolean := false;
      phase_started boolean := false;
    BEGIN
      IF TG_OP = 'UPDATE' THEN
        -- A recorded value never changes: a column moves from NULL to a value once.
        IF EXISTS (
          SELECT 1 FROM jsonb_each(to_jsonb(OLD)) AS recorded(column_name, recorded_value)
          WHERE jsonb_typeof(recorded.recorded_value) <> 'null'
            AND to_jsonb(NEW) -> recorded.column_name IS DISTINCT FROM recorded.recorded_value
        ) THEN
          RAISE EXCEPTION 'an export attempt cannot change a recorded value' USING ERRCODE = '23514';
        END IF;
        -- An ended attempt keeps its record. Only the stamp of the remote removal can follow.
        IF OLD.ended_at IS NOT NULL
           AND to_jsonb(NEW) - 'remote_removed_at' IS DISTINCT FROM to_jsonb(OLD) - 'remote_removed_at' THEN
          RAISE EXCEPTION 'an ended export attempt records nothing but its remote removal' USING ERRCODE = '23514';
        END IF;
        -- Past the check above, a changed column outside this exempt set is a phase start: a Pod
        -- UID, the capture or the staging identity leaving NULL. The exempt evidence columns
        -- record an action the storage provider already took (the upload id, the seal, the
        -- completed version), so they stay recordable until ended_at is set: refusing one would
        -- leave a stored object this row never names, which cleanup could then only find by key.
        -- The outcome columns stay writable after the window, which is when the executor ends and cleans up.
        phase_started := to_jsonb(NEW) - ARRAY[
            'upload_id', 'sealed_bytes', 'sealed_sha256', 'sealed_parts', 'version_id', 'completed_at',
            'verified_at', 'link_url', 'link_expires_at', 'ended_at', 'remote_removed_at']
          IS DISTINCT FROM to_jsonb(OLD) - ARRAY[
            'upload_id', 'sealed_bytes', 'sealed_sha256', 'sealed_parts', 'version_id', 'completed_at',
            'verified_at', 'link_url', 'link_expires_at', 'ended_at', 'remote_removed_at'];
      END IF;

      -- OLD exists only on UPDATE, so it is never named in the same expression as the INSERT test.
      IF NEW.verified_at IS NOT NULL THEN
        IF TG_OP = 'INSERT' THEN
          publishing := true;
        ELSE
          publishing := OLD.verified_at IS NULL;
        END IF;
      END IF;

      IF TG_OP = 'INSERT' OR publishing THEN
        -- Locks run cell, export, binding: the order that Substrate's own export paths take them in. The
        -- share locks make a concurrent supersede or deletion wait for this write, or this write see it.
        SELECT cell.desired_state INTO cell_state
        FROM %1$I.exomem_cloud_cells AS cell
        WHERE cell.cell_id = NEW.cell_id
        FOR SHARE;
        -- Executor transactions that insert or publish an attempt stay one short statement: this share lock makes the controller's writes to the cell row wait.
        -- A version published after a deleted cell's purge would outlive the purge stamp.
        IF cell_state = 'deleted' THEN
          RAISE EXCEPTION 'a deleted cell takes no export attempt or publication' USING ERRCODE = '23514';
        END IF;
        SELECT export.cell_id, export.recipient, export.requested_state
        INTO export_cell, export_recipient, export_state
        FROM %1$I.exomem_cloud_exports AS export
        WHERE export.export_id = NEW.export_id
        FOR SHARE;
        IF export_cell IS DISTINCT FROM NEW.cell_id OR export_recipient IS NULL THEN
          RAISE EXCEPTION 'an export attempt belongs to a protected export of its own cell' USING ERRCODE = '23514';
        END IF;
      END IF;

      IF publishing THEN
        IF export_state <> 'requested' THEN
          RAISE EXCEPTION 'only a requested export can be published' USING ERRCODE = '23514';
        END IF;
        SELECT binding.replacement_binding_id IS NULL
        INTO binding_current
        FROM %1$I.exomem_cloud_storage_bindings AS binding
        WHERE binding.storage_binding_id = NEW.source_binding_id AND binding.cell_id = NEW.cell_id
        FOR SHARE;
        IF binding_current IS NOT TRUE THEN
          RAISE EXCEPTION 'the export source binding is no longer current' USING ERRCODE = '23514';
        END IF;
      END IF;

      -- No new phase begins, and nothing publishes, at or after the grant's expiry; late evidence
      -- of an action the store already took stays recordable until ended_at. Time is read after the
      -- locks, so a request that arrived before the window closed still fails.
      IF (TG_OP = 'INSERT' OR phase_started OR publishing) AND clock_timestamp() >= NEW.authority_until THEN
        RAISE EXCEPTION 'the export authority window has closed' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $body$;
  $definition$, target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_cloud_export_attempt_guard() FROM PUBLIC', target_schema);
END;
$$;

CREATE TRIGGER exomem_cloud_export_attempt_guard_trigger
BEFORE INSERT OR UPDATE ON exomem_cloud_export_attempts
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_export_attempt_guard();

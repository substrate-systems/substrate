ALTER TABLE exomem_cloud_cells
  ADD COLUMN legacy_imports_fenced_at timestamptz,
  ADD COLUMN legacy_import_retirement_evidence_id uuid,
  ADD COLUMN import_storage_binding_id uuid,
  ADD COLUMN import_serving_pod_uid uuid,
  ADD COLUMN import_serving_pod_ip inet,
  ADD COLUMN import_serving_registration_id uuid,
  ADD COLUMN import_serving_reply_key bytea,
  ADD COLUMN import_serving_reply_until timestamptz,
  ADD CONSTRAINT exomem_import_binding_requires_legacy_fence
    CHECK ((legacy_import_retirement_evidence_id IS NULL OR legacy_imports_fenced_at IS NOT NULL)
      AND (import_storage_binding_id IS NULL OR legacy_import_retirement_evidence_id IS NOT NULL)),
  ADD CONSTRAINT exomem_import_serving_pod_requires_binding
    CHECK ((import_serving_pod_uid IS NULL) = (import_serving_pod_ip IS NULL)
      AND (import_serving_pod_uid IS NULL OR import_storage_binding_id IS NOT NULL)
      AND (import_serving_pod_ip IS NULL OR masklen(import_serving_pod_ip)
        = CASE family(import_serving_pod_ip) WHEN 4 THEN 32 ELSE 128 END)),
  ADD CONSTRAINT exomem_import_serving_registration_complete
    CHECK ((import_serving_registration_id IS NULL) = (import_serving_reply_key IS NULL)
      AND (import_serving_registration_id IS NULL) = (import_serving_reply_until IS NULL)
      AND (import_serving_registration_id IS NULL OR import_serving_pod_uid IS NOT NULL)
      -- Ed25519 SubjectPublicKeyInfo is a fixed DER envelope around 32 key bytes.
      AND (import_serving_reply_key IS NULL OR octet_length(import_serving_reply_key) = 44));

ALTER TABLE exomem_cloud_imports
  ADD COLUMN import_storage_binding_id uuid,
  ADD COLUMN verified_recipient text,
  ADD COLUMN verified_recipient_registration_id uuid,
  ADD COLUMN recipient_lookup_until timestamptz,
  ADD CONSTRAINT exomem_protected_import_has_no_legacy_recipient
    CHECK (import_storage_binding_id IS NULL OR recipient IS NULL),
  ADD CONSTRAINT exomem_verified_recipient_requires_binding
    CHECK ((verified_recipient IS NULL) = (verified_recipient_registration_id IS NULL)
      AND (verified_recipient IS NULL OR import_storage_binding_id IS NOT NULL));

CREATE INDEX exomem_cloud_imports_legacy_recipient_idx
  ON exomem_cloud_imports (cell_id, import_id)
  WHERE recipient IS NOT NULL;

CREATE OR REPLACE FUNCTION exomem_cloud_imports_touch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW.import_id, NEW.cell_id, NEW.kind, NEW.declared_bytes, NEW.declared_files, NEW.required_storage_gib)
       IS DISTINCT FROM ROW(OLD.import_id, OLD.cell_id, OLD.kind, OLD.declared_bytes, OLD.declared_files, OLD.required_storage_gib)
       OR (OLD.ciphertext_sha256 IS NOT NULL AND
         ROW(NEW.ciphertext_sha256, NEW.ciphertext_bytes) IS DISTINCT FROM
         ROW(OLD.ciphertext_sha256, OLD.ciphertext_bytes))
       OR (OLD.part_etags IS NOT NULL AND NEW.part_etags IS DISTINCT FROM OLD.part_etags)
       OR (OLD.staged_files IS NOT NULL AND
         ROW(NEW.staged_files, NEW.staged_bytes) IS DISTINCT FROM
         ROW(OLD.staged_files, OLD.staged_bytes)) THEN
      RAISE EXCEPTION 'import request and accepted report are immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.recipient IS NOT NULL AND NEW.recipient IS NULL THEN
      -- Clearing only the retired recipient must preserve the history's timestamp.
      NEW.recipient := OLD.recipient;
      IF NEW IS NOT DISTINCT FROM OLD THEN
        NEW.recipient := NULL;
        RETURN NEW;
      END IF;
      NEW.recipient := NULL;
    END IF;
  END IF;
  NEW.updated_at := now();
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_notify('exomem_cloud_cells', NEW.cell_id);
  ELSIF ROW(NEW.requested_state, NEW.ciphertext_sha256, NEW.ciphertext_bytes, NEW.part_etags)
        IS DISTINCT FROM ROW(OLD.requested_state, OLD.ciphertext_sha256, OLD.ciphertext_bytes, OLD.part_etags) THEN
    PERFORM pg_notify('exomem_cloud_cells', NEW.cell_id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION exomem_cloud_import_authority_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cell_fence timestamptz;
  actual_binding uuid;
  registration_id uuid;
  registration_until timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.import_storage_binding_id IS DISTINCT FROM OLD.import_storage_binding_id THEN
      RAISE EXCEPTION 'the import storage binding is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.verified_recipient IS NOT NULL AND (
       NEW.verified_recipient IS DISTINCT FROM OLD.verified_recipient
       OR NEW.verified_recipient_registration_id IS DISTINCT FROM OLD.verified_recipient_registration_id
    ) THEN
      RAISE EXCEPTION 'the verified import recipient is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.verified_recipient IS NOT NULL AND OLD.verified_recipient IS NULL
       AND (OLD.recipient_lookup_until IS NULL OR OLD.recipient_lookup_until <= clock_timestamp()) THEN
      RETURN NULL;
    END IF;
    -- Cleanup and observations that grant no transport authority can continue.
    IF NOT (
      (NEW.recipient IS NOT NULL AND NEW.recipient IS DISTINCT FROM OLD.recipient)
      OR (NEW.upload_id IS NOT NULL AND NEW.upload_id IS DISTINCT FROM OLD.upload_id)
      OR (NEW.part_urls IS NOT NULL AND NEW.part_urls IS DISTINCT FROM OLD.part_urls)
      -- Without part URLs this timestamp can schedule another cleanup attempt.
      OR (NEW.part_urls IS NOT NULL AND NEW.urls_expire_at IS NOT NULL
          AND NEW.urls_expire_at IS DISTINCT FROM OLD.urls_expire_at)
      OR (NEW.ciphertext_sha256 IS NOT NULL AND NEW.ciphertext_sha256 IS DISTINCT FROM OLD.ciphertext_sha256)
      OR (NEW.part_etags IS NOT NULL AND NEW.part_etags IS DISTINCT FROM OLD.part_etags)
      OR (NEW.operation_grant IS NOT NULL AND NEW.operation_grant IS DISTINCT FROM OLD.operation_grant)
      OR (NEW.requested_state = 'uploaded' AND NEW.requested_state IS DISTINCT FROM OLD.requested_state)
      OR (NEW.verified_recipient IS NOT NULL AND NEW.verified_recipient IS DISTINCT FROM OLD.verified_recipient)
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  -- The app locks the cell first. An observation can already hold the import
  -- row, so a busy cell must cause a retry instead of a lock-order reversal.
  SELECT legacy_imports_fenced_at, import_storage_binding_id,
         import_serving_registration_id, import_serving_reply_until
  INTO STRICT cell_fence, actual_binding, registration_id, registration_until
  FROM exomem_cloud_cells WHERE cell_id = NEW.cell_id FOR SHARE NOWAIT;

  IF cell_fence IS NULL THEN
    IF NEW.import_storage_binding_id IS NOT NULL THEN
      RAISE EXCEPTION 'the cell has not enrolled for protected imports' USING ERRCODE = '23514';
    END IF;
  ELSIF actual_binding IS NULL OR NEW.import_storage_binding_id IS DISTINCT FROM actual_binding THEN
    RAISE EXCEPTION 'import authority requires the current protected storage binding' USING ERRCODE = '23514';
  END IF;
  IF NEW.import_storage_binding_id IS NOT NULL AND (
     NEW.requested_state NOT IN ('requested', 'uploaded')
     OR (TG_OP = 'UPDATE' AND OLD.requested_state <> 'requested')) THEN
    RAISE EXCEPTION 'only an open protected import can receive transport authority' USING ERRCODE = '23514';
  END IF;
  IF NEW.verified_recipient IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.verified_recipient IS NULL)
     AND (NEW.verified_recipient_registration_id IS NULL
          OR registration_id IS DISTINCT FROM NEW.verified_recipient_registration_id
          OR registration_until IS NULL OR registration_until <= clock_timestamp()) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_cloud_import_authority_guard_trigger
BEFORE INSERT OR UPDATE OF import_storage_binding_id, recipient, upload_id, part_urls,
  urls_expire_at, ciphertext_sha256, part_etags, operation_grant, requested_state,
  verified_recipient, verified_recipient_registration_id
ON exomem_cloud_imports
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_import_authority_guard();

CREATE FUNCTION exomem_cloud_import_enrolment_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.legacy_imports_fenced_at IS NOT NULL AND NEW.legacy_imports_fenced_at IS DISTINCT FROM OLD.legacy_imports_fenced_at THEN
    RAISE EXCEPTION 'the legacy import fence is permanent' USING ERRCODE = '23514';
  END IF;
  IF NEW.legacy_import_retirement_evidence_id IS DISTINCT FROM OLD.legacy_import_retirement_evidence_id
     AND (OLD.legacy_imports_fenced_at IS NULL OR OLD.legacy_import_retirement_evidence_id IS NOT NULL) THEN
    RAISE EXCEPTION 'retire legacy import authority under the permanent fence' USING ERRCODE = '23514';
  END IF;
  IF NEW.import_storage_binding_id IS NOT NULL
     AND NEW.import_storage_binding_id IS DISTINCT FROM OLD.import_storage_binding_id
     AND (OLD.legacy_import_retirement_evidence_id IS NULL OR EXISTS (
       SELECT 1 FROM exomem_cloud_imports WHERE cell_id = NEW.cell_id AND recipient IS NOT NULL
     ) OR EXISTS (
       SELECT 1 FROM exomem_cloud_imports WHERE cell_id = NEW.cell_id AND import_storage_binding_id IS NULL AND (
         observed_state IS NULL
         OR observed_state IN ('key_ready', 'importing', 'cleanup_running', 'cleanup_stopping', 'cleanup_discard_stopping', 'cleanup_pending')
         OR (requested_state = 'discard_requested' AND observed_state IS DISTINCT FROM 'discarded')
       )
     )) THEN
    RAISE EXCEPTION 'fence legacy imports and clear their recipients before enrolment' USING ERRCODE = '23514';
  END IF;
  IF NEW.import_storage_binding_id IS DISTINCT FROM OLD.import_storage_binding_id
     AND NEW.import_serving_pod_uid IS NOT NULL
     AND NEW.import_serving_pod_uid IS NOT DISTINCT FROM OLD.import_serving_pod_uid THEN
    RAISE EXCEPTION 'a new storage binding requires a newly verified serving Pod' USING ERRCODE = '23514';
  END IF;
  IF OLD.import_serving_registration_id IS NOT NULL
     AND NEW.import_serving_registration_id IS NOT DISTINCT FROM OLD.import_serving_registration_id
     AND (NEW.import_serving_reply_key IS DISTINCT FROM OLD.import_serving_reply_key
          OR NEW.import_serving_pod_uid IS DISTINCT FROM OLD.import_serving_pod_uid
          OR NEW.import_storage_binding_id IS DISTINCT FROM OLD.import_storage_binding_id) THEN
    RAISE EXCEPTION 'a serving registration cannot change its key, Pod or binding' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_cloud_import_enrolment_guard_trigger
BEFORE UPDATE OF legacy_imports_fenced_at, legacy_import_retirement_evidence_id,
  import_storage_binding_id, import_serving_pod_uid,
  import_serving_registration_id, import_serving_reply_key
ON exomem_cloud_cells
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_import_enrolment_guard();

DO $$
DECLARE
  target_schema text := current_schema();
BEGIN
  -- The caller can change its search path. Resolve the real tables before pg_temp.
  EXECUTE format(
    'ALTER FUNCTION %1$I.exomem_cloud_import_authority_guard() SET search_path = pg_catalog, %1$I, pg_temp',
    target_schema
  );
  EXECUTE format(
    'ALTER FUNCTION %1$I.exomem_cloud_import_enrolment_guard() SET search_path = pg_catalog, %1$I, pg_temp',
    target_schema
  );
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_clear_retired_import_recipients(target_cell text) RETURNS integer
    LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $body$
      WITH retired AS (
        SELECT request.import_id FROM %1$I.exomem_cloud_imports AS request
        JOIN %1$I.exomem_cloud_cells AS cell ON cell.cell_id = request.cell_id
        WHERE request.cell_id = target_cell AND request.recipient IS NOT NULL
          AND cell.legacy_import_retirement_evidence_id IS NOT NULL
          -- These are the C5 protocol's terminal observations.
          AND request.observed_state IN ('done', 'failed', 'expired', 'discarded')
          AND (request.requested_state <> 'discard_requested' OR request.observed_state = 'discarded')
        ORDER BY request.import_id
        LIMIT 100 FOR UPDATE OF request SKIP LOCKED
      ), cleared AS (
        UPDATE %1$I.exomem_cloud_imports AS request SET recipient = NULL
        FROM retired WHERE request.import_id = retired.import_id
        RETURNING request.import_id
      )
      SELECT count(*)::integer FROM cleared;
    $body$;
  $definition$, target_schema);
  EXECUTE format(
    'REVOKE ALL ON FUNCTION %I.exomem_clear_retired_import_recipients(text) FROM PUBLIC',
    target_schema
  );
END;
$$;

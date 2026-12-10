-- Migration 0120 — what the control plane issued for each cell.
--
-- Each owner export, import operation grant and cell deletion gets one
-- append-only row, which the cell's access log lists apart from the records
-- the cell itself sent. Triggers write the rows, not the application paths: a
-- write that skips the application, or a new path that forgets to record,
-- still leaves an entry. This catches mistakes, not a compromised control
-- plane: the schema owner can still disable a trigger or edit this table.
--
-- No column holds a grant. An entry says that a grant was signed, never the
-- grant itself, which is a bearer authority.

CREATE TABLE exomem_cloud_issued_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- RESTRICT, never CASCADE: removing a cell row must not erase what was
  -- issued for it, so the removal fails while the cell has entries.
  cell_id text NOT NULL REFERENCES exomem_cloud_cells(cell_id) ON DELETE RESTRICT,
  -- A closed protocol set: each kind is one trigger event below, so a new kind
  -- arrives with its own trigger in a migration.
  kind text NOT NULL
    CHECK (kind IN ('export', 'import_grant', 'deletion', 'deletion_grant')),
  operation_id text,
  -- NULL only on a backfilled row whose source recorded no time.
  issued_at timestamptz,
  signed boolean NOT NULL,
  -- A closed protocol set: the path of the write, not who made it. 'unknown'
  -- marks the rows this migration backfills.
  write_path text NOT NULL CHECK (write_path IN ('application', 'direct', 'unknown')),
  CHECK ((kind IN ('export', 'import_grant')) = (operation_id IS NOT NULL)),
  CHECK (issued_at IS NOT NULL OR write_path = 'unknown')
);

-- The index by cell and time: an entry's id follows the order in which it was
-- recorded, and the backfill below inserts in time order, so the access log
-- pages newest first by id with one cursor.
CREATE INDEX exomem_cloud_issued_entries_cell_idx
  ON exomem_cloud_issued_entries (cell_id, id DESC);

REVOKE ALL ON exomem_cloud_issued_entries FROM PUBLIC;

-- The function is SECURITY DEFINER so it can write the table that no role may
-- write, and pins its search_path and table names to this schema.
DO $$
DECLARE target_schema text := current_schema();
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    REVOKE ALL ON exomem_cloud_issued_entries FROM substrate_app;
  END IF;
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_cloud_record_issuance() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $body$
    DECLARE
      -- The application sets exomem.issuer inside its transaction. It shows the
      -- path of the write, not who made it: any role can set the setting.
      -- A deletion entry reads the mark when the transaction commits, so a
      -- transaction that clears it before commit is recorded as direct.
      path text := CASE WHEN current_setting('exomem.issuer', true) = 'application'
        THEN 'application' ELSE 'direct' END;
      committed_grant text;
    BEGIN
      -- An error here rolls back the issuing write on purpose: an issuance
      -- that cannot be recorded does not happen.
      IF TG_ARGV[0] = 'export' THEN
        INSERT INTO %1$I.exomem_cloud_issued_entries
          (cell_id, kind, operation_id, issued_at, signed, write_path)
        VALUES (NEW.cell_id, 'export', NEW.export_id::text, clock_timestamp(),
          NEW.operation_grant IS NOT NULL, path);
      ELSIF TG_ARGV[0] = 'import_grant' THEN
        INSERT INTO %1$I.exomem_cloud_issued_entries
          (cell_id, kind, operation_id, issued_at, signed, write_path)
        VALUES (NEW.cell_id, 'import_grant', NEW.import_id::text, clock_timestamp(), true, path);
      ELSIF TG_ARGV[0] = 'cell' THEN
        IF OLD.desired_state IS DISTINCT FROM 'deleted' AND NEW.desired_state = 'deleted' THEN
          -- The trigger runs at commit and reads the row as committed: the
          -- application signs the deletion grant in a later statement of the
          -- deleting transaction, and one deletion is one entry.
          SELECT cell.deletion_grant INTO committed_grant
          FROM %1$I.exomem_cloud_cells AS cell WHERE cell.cell_id = NEW.cell_id;
          INSERT INTO %1$I.exomem_cloud_issued_entries
            (cell_id, kind, operation_id, issued_at, signed, write_path)
          VALUES (NEW.cell_id, 'deletion', NULL, clock_timestamp(), committed_grant IS NOT NULL, path);
        ELSIF NOT EXISTS (
          SELECT 1 FROM %1$I.exomem_cloud_issued_entries AS entry
          WHERE entry.cell_id = NEW.cell_id AND entry.kind = 'deletion' AND entry.signed
        ) THEN
          -- A grant signed after its deletion committed, as the grant backfill
          -- does, is its own entry; a grant its deletion entry shows is not.
          INSERT INTO %1$I.exomem_cloud_issued_entries
            (cell_id, kind, operation_id, issued_at, signed, write_path)
          VALUES (NEW.cell_id, 'deletion_grant', NULL, clock_timestamp(), true, path);
        END IF;
      ELSE
        RAISE EXCEPTION 'exomem_cloud_record_issuance has no event %%', TG_ARGV[0];
      END IF;
      RETURN NULL;
    END;
    $body$;
  $definition$, target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_cloud_record_issuance() FROM PUBLIC', target_schema);
END;
$$;

-- An export's operation grant is stored once, at creation, so the insert is
-- the issuance: one entry, signed or not.
CREATE TRIGGER exomem_cloud_exports_issued
AFTER INSERT ON exomem_cloud_exports
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_record_issuance('export');

-- An import is issued when its grant is signed. The application rewrites the
-- column on every upload step, so a NULL or unchanged value records nothing.
CREATE TRIGGER exomem_cloud_imports_issued
AFTER UPDATE OF operation_grant ON exomem_cloud_imports
FOR EACH ROW
WHEN (NEW.operation_grant IS NOT NULL AND NEW.operation_grant IS DISTINCT FROM OLD.operation_grant)
EXECUTE FUNCTION exomem_cloud_record_issuance('import_grant');

CREATE TRIGGER exomem_cloud_imports_issued_on_insert
AFTER INSERT ON exomem_cloud_imports
FOR EACH ROW
WHEN (NEW.operation_grant IS NOT NULL)
EXECUTE FUNCTION exomem_cloud_record_issuance('import_grant');

-- cellctl updates this hot row often, so the trigger fires only on the two
-- columns and transitions it records. It is deferred to commit so a deletion
-- and the grant signed later in its transaction make one entry.
CREATE CONSTRAINT TRIGGER exomem_cloud_cells_issued
AFTER UPDATE OF desired_state, deletion_grant ON exomem_cloud_cells
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (
  (OLD.desired_state IS DISTINCT FROM 'deleted' AND NEW.desired_state = 'deleted')
  OR (OLD.deletion_grant IS NULL AND NEW.deletion_grant IS NOT NULL)
)
EXECUTE FUNCTION exomem_cloud_record_issuance('cell');

-- The backfill reads each signed grant's own iat, as readCellDeletionSet does
-- for deletion grants. A grant that does not decode gives NULL, never an error.
CREATE FUNCTION pg_temp.exomem_grant_issued_at(grant_token text) RETURNS timestamptz
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  payload text := translate(split_part(grant_token, '.', 2), '-_', '+/');
  claims jsonb;
BEGIN
  claims := convert_from(
    decode(rpad(payload, (length(payload) + 3) / 4 * 4, '='), 'base64'), 'UTF8'
  )::jsonb;
  IF jsonb_typeof(claims -> 'iat') IS DISTINCT FROM 'number' THEN
    RETURN NULL;
  END IF;
  RETURN to_timestamp((claims ->> 'iat')::bigint);
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

-- Exports keep their creation time; signed import and deletion grants give
-- their iat. A cell deleted before migration 0084 added the deletion grant
-- records no deletion time of its own, so its entry gets NULL.
INSERT INTO exomem_cloud_issued_entries (cell_id, kind, operation_id, issued_at, signed, write_path)
SELECT cell_id, kind, operation_id, issued_at, signed, 'unknown'
FROM (
  SELECT cell_id, 'export' AS kind, export_id::text AS operation_id,
    created_at AS issued_at, operation_grant IS NOT NULL AS signed
  FROM exomem_cloud_exports
  UNION ALL
  SELECT cell_id, 'import_grant', import_id::text,
    pg_temp.exomem_grant_issued_at(operation_grant), true
  FROM exomem_cloud_imports
  WHERE operation_grant IS NOT NULL
  UNION ALL
  SELECT cell_id, 'deletion', NULL,
    pg_temp.exomem_grant_issued_at(deletion_grant), deletion_grant IS NOT NULL
  FROM exomem_cloud_cells
  WHERE desired_state = 'deleted'
) AS issued
ORDER BY issued_at NULLS FIRST, cell_id, operation_id;

DROP FUNCTION pg_temp.exomem_grant_issued_at(text);

-- Migration 0123 (Exomem rename-stored-identifiers-to-evermatter, task 6.3.2, design D7): the
-- Kubernetes namespace that cellctl chose for a cell, stored once so that a later setting can give
-- new cells `evm-cell-<cell id>` while an existing cell keeps `exo-cell-<cell id>`.
-- scripts/exomem-cloud-grants.sql gives exomem_cellctl UPDATE on this column and exomem_gateway
-- SELECT on it. substrate_app holds no write, so only the controller's own choice reaches a URL.
--
-- Observed state, written by cellctl before a cell's first namespace apply, the way `node` and
-- `volume_id` are written at first placement. NULL means no namespace is recorded yet, and readers
-- address such a cell as `exo-cell-<cell id>`. The CHECK fixes the pair of prefixes and ties the
-- name to this row's own cell id, so a name for another cell or another prefix never lands here.
--
-- A stored name is write-once. The trigger refuses any UPDATE that replaces or clears it, for every
-- role, because a cell never moves between namespaces and a changed name would point the gateway
-- and every operator tool at a namespace that holds no cell. NULL to a valid name stays allowed,
-- and so does writing the same name again. The refusal costs nothing when it fires wrongly: cellctl
-- decides the name once and writes it before the first apply. A write to the column never changes
-- the desired columns, so the generation trigger of 0056 stays quiet on it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_cloud_cells
  ADD COLUMN namespace text,
  ADD CONSTRAINT exomem_cloud_cells_namespace_check CHECK (
    namespace IS NULL OR namespace IN ('exo-cell-' || cell_id, 'evm-cell-' || cell_id)
  );

CREATE FUNCTION exomem_cloud_cells_namespace_final() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.namespace IS NOT NULL AND NEW.namespace IS DISTINCT FROM OLD.namespace THEN
    RAISE EXCEPTION 'a stored cell namespace is write-once';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_cloud_cells_namespace_final_trigger
BEFORE UPDATE ON exomem_cloud_cells
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_cells_namespace_final();

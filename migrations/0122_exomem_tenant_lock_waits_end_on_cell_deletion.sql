-- A tenant-lock wait ends when its cell is deleted (make-cloud-cells-operator-resistant task 5.14).
-- Without this a live wait outlived its cell: assistants kept its notice, Home could neither show
-- nor cancel it, and the one-live-wait index refused a new request until it lapsed.

-- Neither existing reason fits: no ceremony ran and the cell never locked, it went away.
ALTER TABLE exomem_tenant_lock_waits DROP CONSTRAINT exomem_tenant_lock_waits_cancel_reason_check;
ALTER TABLE exomem_tenant_lock_waits ADD CONSTRAINT exomem_tenant_lock_waits_cancel_reason_check
  CHECK (cancel_reason IN ('ceremony', 'cell_locked', 'cell_deleted'));

-- A trigger, not a call in each deleting path: the billing lapse, the account deletion, the unpaid
-- invite expiry and an operator's direct UPDATE all set desired_state, and every one of them must
-- end the waits in its own transaction. It runs as the deleting role, which is the owner or
-- substrate_app; substrate_app already holds UPDATE on the columns it writes.
CREATE FUNCTION exomem_tenant_lock_waits_end_on_cell_deletion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE exomem_tenant_lock_waits
  SET state = 'cancelled', cancel_reason = 'cell_deleted', ended_at = now()
  -- tenant_id first: it reaches the live-wait unique index, where cell_id alone has none.
  WHERE tenant_id = NEW.tenant_id AND cell_id = NEW.cell_id AND state IN ('waiting', 'matured');
  RETURN NULL;
END;
$$;

CREATE TRIGGER exomem_cloud_cells_end_lock_waits
AFTER UPDATE OF desired_state ON exomem_cloud_cells
FOR EACH ROW
WHEN (OLD.desired_state IS DISTINCT FROM 'deleted' AND NEW.desired_state = 'deleted')
EXECUTE FUNCTION exomem_tenant_lock_waits_end_on_cell_deletion();

DO $$
DECLARE
  target_schema text := current_schema();
BEGIN
  -- The caller can change its search path. Resolve the real table before pg_temp.
  EXECUTE format(
    'ALTER FUNCTION %1$I.exomem_tenant_lock_waits_end_on_cell_deletion() SET search_path = pg_catalog, %1$I, pg_temp',
    target_schema
  );
END;
$$;

-- A wait whose cell a deletion already reached before this migration ends the same way.
UPDATE exomem_tenant_lock_waits AS wait
SET state = 'cancelled', cancel_reason = 'cell_deleted', ended_at = now()
FROM exomem_cloud_cells AS cell
WHERE cell.cell_id = wait.cell_id AND cell.desired_state = 'deleted'
  AND wait.state IN ('waiting', 'matured');

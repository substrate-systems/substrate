-- Migration 0129 — the record of each item that was removed from a Cloud account for good
-- (Exomem remove-item-from-cloud-cell, task 5a).
--
-- An operator run removes one saved item from a cell. Before it changes the cell it writes a case
-- here, and a later restore of a backup asks these cases whether the copy is older than a removal.
-- The run also sets the active flag on the cell's row, which cellctl reads.
--
-- The owner of the database writes the cases, their running number and the flag.
-- scripts/exomem-cloud-grants.sql gives exomem_cellctl SELECT on all three, and no other role a right
-- on the two tables or a write on the flag.
--
-- Additive: the web app and the cellctl before this change read and write none of it.
SET LOCAL lock_timeout = '5s';

-- The operator sets this while a run owns the cell, so that cellctl leaves the cell alone meanwhile. No
-- constraint ties it to the desired state, so the web app can still mark the cell as deleted.
ALTER TABLE exomem_cloud_cells
  ADD COLUMN removal_active boolean NOT NULL DEFAULT false;

-- A changed flag bumps the generation and notifies, as a changed desired column does, so cellctl sees
-- the change at once and still sees it when it missed the notification. The rest is 0071's function.
CREATE OR REPLACE FUNCTION exomem_cloud_cells_touch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_notify('exomem_cloud_cells', NEW.cell_id);
  ELSIF NEW.desired_state IS DISTINCT FROM OLD.desired_state
     OR NEW.desired_image IS DISTINCT FROM OLD.desired_image
     OR NEW.storage_gib IS DISTINCT FROM OLD.storage_gib
     OR NEW.removal_active IS DISTINCT FROM OLD.removal_active THEN
    NEW.generation := OLD.generation + 1;
    PERFORM pg_notify('exomem_cloud_cells', NEW.cell_id);
  END IF;
  RETURN NEW;
END;
$$;

-- No column takes a title, a path or a text of the item: each one is a uuid, a time, a date, a closed
-- list or a fixed pattern. No column is for a digest of its content either.
CREATE TABLE exomem_cloud_removal_cases (
  -- The operator's id of the case. Never the case code: only the account holder knows that one.
  case_id uuid PRIMARY KEY,
  -- No foreign key on any of the next three. A case is evidence that outlives its cell and its account,
  -- and it must also load into a restored database that lacks their rows.
  tenant_id uuid NOT NULL,
  -- Text that holds only a cell id, in the pattern of exomem_cloud_cells.
  cell_id text NOT NULL CHECK (cell_id ~ '^[a-z2-7]{16}$'),
  -- The id in exomem_users of the person who asked, never a name or an address.
  requester_id uuid NOT NULL,
  -- The uuid of the item's memory reference. It says nothing about the page.
  item_id uuid NOT NULL,
  -- Text that holds only a code of this closed list: why the item goes.
  reason_code text NOT NULL CHECK (reason_code IN ('owner_request')),
  -- SHA-256 over the item's reference, the reference of the request note and the recipients of the
  -- answer, so that another request cannot run under this case. Never over the item's content, because
  -- a short text can be guessed from its digest. It goes when the case closes.
  request_digest bytea CHECK (octet_length(request_digest) = 32),

  -- Text that holds only a code of this closed list: how far the case is, and how it ended.
  state text NOT NULL CHECK (state IN (
    'accepted', 'rolled_back', 'retiring', 'live_removed', 'awaiting_expiry', 'closed', 'undone'
  )),

  requested_at timestamptz NOT NULL,
  -- The approval from which the wait of the run counts.
  approved_at timestamptz NOT NULL,
  -- When apply started. The expiry bound counts from here.
  accepted_at timestamptz NOT NULL,
  rolled_back_at timestamptz,
  -- When the removal from the serving cell was verified.
  live_removed_at timestamptz,
  -- The UTC date by which the last copy in a backup expires.
  expires_on date,
  -- An earlier expires_on that passed while a copy was still there. This is a failure of the run.
  expiry_missed_on date,
  closed_at timestamptz,
  -- When a restore brought the item back with the account holder's agreement.
  undone_at timestamptz,

  -- The first backup without the item. A restore refuses a copy that is older than this time, which is
  -- the one that the snapshot itself records.
  -- Text that holds only the id that the backup tool gave the snapshot, in hex.
  clean_snapshot_id text CHECK (clean_snapshot_id ~ '^[0-9a-f]{64}$'),
  clean_snapshot_at timestamptz,

  -- The days on which earlier volumes of the cell were deleted that had no key of their own, by kind:
  -- volumes under a shared key, and volumes on a node's disk. They can leave remains behind.
  shared_key_volumes_deleted_on date[] NOT NULL DEFAULT '{}'
    CHECK (array_position(shared_key_volumes_deleted_on, NULL) IS NULL),
  local_volumes_deleted_on date[] NOT NULL DEFAULT '{}'
    CHECK (array_position(local_volumes_deleted_on, NULL) IS NULL),

  CONSTRAINT exomem_cloud_removal_cases_request_order
    CHECK (requested_at <= approved_at AND approved_at <= accepted_at),
  CONSTRAINT exomem_cloud_removal_cases_digest_while_open CHECK (
    CASE WHEN state = 'closed' THEN request_digest IS NULL
      ELSE state IN ('rolled_back', 'undone') OR request_digest IS NOT NULL END
  ),
  CONSTRAINT exomem_cloud_removal_cases_clean_snapshot_pair
    CHECK ((clean_snapshot_id IS NULL) = (clean_snapshot_at IS NULL)),
  -- A restore compares against these states, so none of them exists without the time to compare with.
  CONSTRAINT exomem_cloud_removal_cases_clean_snapshot_known
    CHECK (state IN ('accepted', 'rolled_back') OR clean_snapshot_at IS NOT NULL),
  CONSTRAINT exomem_cloud_removal_cases_live_removed_known CHECK (
    state NOT IN ('live_removed', 'awaiting_expiry', 'closed') OR live_removed_at IS NOT NULL
  ),
  CONSTRAINT exomem_cloud_removal_cases_expiry_known
    CHECK (state NOT IN ('awaiting_expiry', 'closed') OR expires_on IS NOT NULL),
  CONSTRAINT exomem_cloud_removal_cases_end_known CHECK (
    (state <> 'rolled_back' OR rolled_back_at IS NOT NULL)
    AND (state <> 'closed' OR closed_at IS NOT NULL)
    AND (state <> 'undone' OR undone_at IS NOT NULL)
  ),
  -- A restore ignores a rolled back case. A run has no way back after the item has left the serving cell,
  -- so such a case never reads as rolled back.
  CONSTRAINT exomem_cloud_removal_cases_no_late_way_back
    CHECK (state <> 'rolled_back' OR live_removed_at IS NULL)
);

-- The running number of the cases, in one row that exists from this migration on, also while there is
-- no case. The index of the exported cases holds the number that it was written at. A table with a
-- lower number than that index came back from an older backup, and it is no proof that an account has
-- no case. Read the cases and the number in one statement or one REPEATABLE READ transaction.
CREATE TABLE exomem_cloud_removal_case_counter (
  id int PRIMARY KEY CHECK (id = 1),
  running_number bigint NOT NULL CHECK (running_number >= 0)
);

INSERT INTO exomem_cloud_removal_case_counter (id, running_number) VALUES (1, 0);

-- Every written case raises the number in its own transaction. The update holds the counter's row until
-- that transaction ends, so a second writer waits and raises the number that the first one left.
CREATE FUNCTION exomem_cloud_removal_cases_count() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE exomem_cloud_removal_case_counter SET running_number = running_number + 1 WHERE id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the running number of the removal cases is missing';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER exomem_cloud_removal_cases_count_trigger
AFTER INSERT OR UPDATE ON exomem_cloud_removal_cases
FOR EACH ROW EXECUTE FUNCTION exomem_cloud_removal_cases_count();

-- A lost case or a lowered number would let a restore open a copy that holds a removed item. These
-- triggers refuse to delete a case and to lower the number, for the owner too. A case that was opened by
-- mistake ends as rolled back, so a wrong refusal costs one row that stays.
CREATE FUNCTION exomem_cloud_removal_record_kept() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a removal case stays, and its running number never falls';
END;
$$;

CREATE TRIGGER exomem_cloud_removal_cases_kept_trigger
BEFORE DELETE OR TRUNCATE ON exomem_cloud_removal_cases
FOR EACH STATEMENT EXECUTE FUNCTION exomem_cloud_removal_record_kept();

CREATE TRIGGER exomem_cloud_removal_case_counter_kept_trigger
BEFORE DELETE OR TRUNCATE ON exomem_cloud_removal_case_counter
FOR EACH STATEMENT EXECUTE FUNCTION exomem_cloud_removal_record_kept();

CREATE TRIGGER exomem_cloud_removal_case_counter_rises_trigger
BEFORE UPDATE ON exomem_cloud_removal_case_counter
FOR EACH ROW WHEN (NEW.running_number < OLD.running_number)
EXECUTE FUNCTION exomem_cloud_removal_record_kept();

-- The default privileges of substrate_owner give substrate_app every right on a new table, and the
-- grants script runs only after this migration has committed. So the migration takes them back itself.
REVOKE ALL ON exomem_cloud_removal_cases, exomem_cloud_removal_case_counter FROM PUBLIC;

DO $$
DECLARE target_schema text := current_schema();
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    REVOKE ALL ON exomem_cloud_removal_cases, exomem_cloud_removal_case_counter FROM substrate_app;
  END IF;
  -- The caller can change its search path. Resolve the real counter before pg_temp.
  EXECUTE format(
    'ALTER FUNCTION %1$I.exomem_cloud_removal_cases_count() SET search_path = pg_catalog, %1$I, pg_temp',
    target_schema
  );
END;
$$;

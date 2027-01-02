-- The record of image changes (lock-cloud-identity-rows-and-record-issuance, D13).
-- The image decides which program a cell runs. Three tables name one: a cell's own
-- row, the release image in the settings, and the last good image that the
-- controller falls back to while a rollout is paused. Each change of one of them
-- writes one line in its own transaction, and a line that cannot be written fails
-- the change.

-- The timeout bounds each wait. One statement takes the locks in the order that
-- the release route writes these tables. The controller can hold them in another
-- order, so a deadlock can fail this migration, and the operator starts the job again.
SET LOCAL lock_timeout = '5s';

LOCK TABLE exomem_cloud_rollout, exomem_cloud_settings, exomem_cloud_cells
  IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE exomem_cloud_image_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The database clock at the changing statement, not at the start of its transaction.
  changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- Which value changed. A closed set that this schema fixes, one for each recorded column:
  -- cell_desired is a cell's own image, cell_observed is the image that the controller
  -- reports for it, release is the image that every other cell follows, and last_good is
  -- the image that they follow while a rollout is paused.
  subject text NOT NULL CHECK (subject IN ('cell_desired', 'cell_observed', 'release', 'last_good')),
  cell_id text,
  -- Empty when there was no image before, or is none now.
  old_image text,
  new_image text,
  -- The role that connected (session_user), not the owner that the recording function runs as.
  database_role text NOT NULL,
  CHECK ((cell_id IS NOT NULL) = (subject IN ('cell_desired', 'cell_observed'))),
  CHECK (old_image IS DISTINCT FROM new_image)
);

-- One cell's lines, newest first. The primary key serves the newest lines of all.
CREATE INDEX exomem_cloud_image_changes_cell_idx
  ON exomem_cloud_image_changes (cell_id, id) WHERE cell_id IS NOT NULL;

-- The record refuses every writer that is not the schema owner, whatever rights the
-- writer holds. The recording function runs as the schema owner. Nothing deletes a line.
CREATE TRIGGER exomem_cloud_image_changes_owner_only
  AFTER INSERT OR UPDATE OR DELETE ON exomem_cloud_image_changes
  FOR EACH STATEMENT EXECUTE FUNCTION exomem_refuse_unless_schema_owner();
CREATE TRIGGER exomem_cloud_image_changes_owner_only_truncate
  BEFORE TRUNCATE ON exomem_cloud_image_changes
  FOR EACH STATEMENT EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- Default privileges would give the web app's role every right on the new table. Take
-- back each right that any other role holds, in the transaction that creates it. The
-- grants script then gives select to the roles that read the record.
DO $migration$
DECLARE
  holder record;
BEGIN
  FOR holder IN
    SELECT DISTINCT acl.grantee
    FROM pg_class AS relation, aclexplode(relation.relacl) AS acl
    WHERE relation.oid = to_regclass('exomem_cloud_image_changes') AND acl.grantee <> relation.relowner
  LOOP
    EXECUTE format(
      'REVOKE ALL ON exomem_cloud_image_changes FROM %s',
      CASE WHEN holder.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(holder.grantee)) END
    );
  END LOOP;
END;
$migration$;

-- Runs as the schema owner, because the roles that change an image hold nothing on the
-- record. It pins its path and names every object with its schema, so a temporary table
-- cannot take the place of the record. It has no exception handler: an error, which names
-- the record, reaches the statement that changed the image, and that change rolls back.
DO $migration$
DECLARE
  target_schema text := current_schema();
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_record_image_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $body$
    DECLARE
      the_subject text := TG_ARGV[0];
      the_cell text;
      image_before text;
      image_after text;
    BEGIN
      -- OLD is empty on an insert and NEW is empty on a delete, so each is read only
      -- where it exists.
      IF the_subject IN ('cell_desired', 'cell_observed') THEN
        the_cell := NEW.cell_id;
        IF the_subject = 'cell_desired' THEN
          image_after := NEW.desired_image;
          IF TG_OP = 'UPDATE' THEN image_before := OLD.desired_image; END IF;
        ELSE
          image_after := NEW.observed_image;
          IF TG_OP = 'UPDATE' THEN image_before := OLD.observed_image; END IF;
        END IF;
      ELSIF the_subject = 'release' THEN
        -- A row that is renamed to or from this key sets or clears the release image.
        IF TG_OP <> 'INSERT' AND OLD.key = 'cell_image' THEN image_before := OLD.value #>> '{}'; END IF;
        IF TG_OP <> 'DELETE' AND NEW.key = 'cell_image' THEN image_after := NEW.value #>> '{}'; END IF;
      ELSE
        IF TG_OP <> 'INSERT' THEN image_before := OLD.last_good_image; END IF;
        IF TG_OP <> 'DELETE' THEN image_after := NEW.last_good_image; END IF;
      END IF;
      IF image_before IS NOT DISTINCT FROM image_after THEN
        RETURN NULL;
      END IF;
      INSERT INTO %1$I.exomem_cloud_image_changes (subject, cell_id, old_image, new_image, database_role)
      VALUES (the_subject, the_cell, image_before, image_after, session_user);
      RETURN NULL;
    END;
    $body$;
  $definition$, target_schema);

  -- PostgreSQL gives PUBLIC execute on every new function. With it, any role could attach
  -- the function to a trigger on its own table and add lines for changes that never happened.
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_record_image_change() FROM PUBLIC', target_schema);
END;
$migration$;

-- Each trigger is an AFTER row trigger, so it records the stored value. A WHEN clause keeps
-- the function out of the controller's ordinary status updates, which change no image.
CREATE TRIGGER exomem_cloud_cells_desired_image_insert_record
  AFTER INSERT ON exomem_cloud_cells
  FOR EACH ROW WHEN (NEW.desired_image IS NOT NULL)
  EXECUTE FUNCTION exomem_record_image_change('cell_desired');
CREATE TRIGGER exomem_cloud_cells_desired_image_update_record
  AFTER UPDATE ON exomem_cloud_cells
  FOR EACH ROW WHEN (OLD.desired_image IS DISTINCT FROM NEW.desired_image)
  EXECUTE FUNCTION exomem_record_image_change('cell_desired');
CREATE TRIGGER exomem_cloud_cells_observed_image_insert_record
  AFTER INSERT ON exomem_cloud_cells
  FOR EACH ROW WHEN (NEW.observed_image IS NOT NULL)
  EXECUTE FUNCTION exomem_record_image_change('cell_observed');
CREATE TRIGGER exomem_cloud_cells_observed_image_update_record
  AFTER UPDATE ON exomem_cloud_cells
  FOR EACH ROW WHEN (OLD.observed_image IS DISTINCT FROM NEW.observed_image)
  EXECUTE FUNCTION exomem_record_image_change('cell_observed');

-- The settings table holds other keys, and a delete trigger cannot read NEW, so the
-- function picks the key. Both tables change a few times for each release.
CREATE TRIGGER exomem_cloud_settings_release_image_record
  AFTER INSERT OR UPDATE OR DELETE ON exomem_cloud_settings
  FOR EACH ROW EXECUTE FUNCTION exomem_record_image_change('release');
CREATE TRIGGER exomem_cloud_rollout_last_good_image_record
  AFTER INSERT OR UPDATE OR DELETE ON exomem_cloud_rollout
  FOR EACH ROW EXECUTE FUNCTION exomem_record_image_change('last_good');

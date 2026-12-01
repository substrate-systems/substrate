-- Schema releases and the guard function (lock-cloud-identity-rows-and-record-issuance,
-- D2, D5, D9). This migration changes only the catalog: it adds one table and
-- the function that every guard trigger calls.

-- A write to any table below waits behind this transaction until it commits.
-- The timeout bounds each wait, not the migration: when a lock stays busy,
-- the migration fails, the job fails, and the operator starts the job again.
-- One statement takes every lock in the order that admission and revocation
-- already write these tables (users, tenants, then grants, token families,
-- tokens); cell deletion writes them in another order, so a deadlock can fail
-- the migration the same way. SHARE ROW EXCLUSIVE is the mode that CREATE
-- TRIGGER takes.
SET LOCAL lock_timeout = '5s';

LOCK TABLE
  exomem_users,
  exomem_tenants,
  exomem_marketplace_reviewer_credentials,
  exomem_oauth_clients,
  exomem_oauth_grants,
  exomem_oauth_token_families,
  exomem_oauth_refresh_tokens,
  exomem_oauth_access_tokens,
  exomem_cloud_service_credentials
  IN SHARE ROW EXCLUSIVE MODE;

-- The guard. Every trigger of this lock calls it. It refuses the statement
-- unless the role that runs it owns the table. It is not SECURITY DEFINER,
-- because it must see who the caller is. The pinned path keeps a temporary
-- table from taking the place of pg_class, and the body names nothing else.
CREATE FUNCTION exomem_refuse_unless_schema_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $body$
BEGIN
  IF current_user IS DISTINCT FROM (
    SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = TG_RELID
  ) THEN
    RAISE EXCEPTION 'EXOMEM_ROW_LOCKED: % on % is refused', TG_OP, TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END;
$body$;

REVOKE ALL ON FUNCTION exomem_refuse_unless_schema_owner() FROM PUBLIC;

-- One row for each commit whose schema the release job applied or overtook.
-- The job inserts a row once and never updates it.
CREATE TABLE schema_releases (
  commit_sha text PRIMARY KEY CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  -- A closed set that the release pipeline fixes, not data.
  status text NOT NULL CHECK (status IN ('released', 'superseded')),
  -- When the row was written: the release time of a released commit.
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER schema_releases_owner_only
  AFTER INSERT OR UPDATE OR DELETE ON schema_releases
  FOR EACH ROW EXECUTE FUNCTION exomem_refuse_unless_schema_owner();
CREATE TRIGGER schema_releases_owner_only_truncate
  BEFORE TRUNCATE ON schema_releases
  FOR EACH STATEMENT EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- Default privileges would give the web app's role every right on the new
-- table. Take back each right that any other role holds on it, in the
-- transaction that creates it. The grants script then gives select back.
DO $migration$
DECLARE
  holder record;
BEGIN
  FOR holder IN
    SELECT DISTINCT acl.grantee
    FROM pg_class AS relation, aclexplode(relation.relacl) AS acl
    WHERE relation.oid = to_regclass('schema_releases') AND acl.grantee <> relation.relowner
  LOOP
    EXECUTE format(
      'REVOKE ALL ON schema_releases FROM %s',
      CASE WHEN holder.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(holder.grantee)) END
    );
  END LOOP;
END;
$migration$;

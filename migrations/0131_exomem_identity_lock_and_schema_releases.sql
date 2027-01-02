-- Schema releases and the identity lock (lock-cloud-identity-rows-and-record-issuance,
-- D2, D5, D9). This migration changes only the catalog: it adds one table and
-- the guard triggers, and pins the search path of the functions that run as the
-- schema owner for another role.

-- A write to any table below waits behind this transaction until it commits.
-- The timeout bounds each wait, not the migration: when a lock stays busy,
-- the migration fails, the job fails, and the operator starts the job again.
-- One statement takes every lock in the order that admission and revocation
-- already write these tables (users, tenants, sessions, then grants, token families,
-- tokens); cell deletion writes them in another order, so a deadlock can fail
-- the migration the same way. SHARE ROW EXCLUSIVE is the mode that CREATE
-- TRIGGER takes.
SET LOCAL lock_timeout = '5s';

LOCK TABLE
  exomem_users,
  exomem_tenants,
  exomem_cloud_cells,
  exomem_marketplace_reviewer_credentials,
  exomem_sessions,
  exomem_oauth_clients,
  exomem_oauth_grants,
  exomem_oauth_token_families,
  exomem_oauth_refresh_tokens,
  exomem_oauth_access_tokens,
  exomem_cloud_service_credentials
  IN SHARE ROW EXCLUSIVE MODE;

-- Pin the search path of every function that the database can run as the
-- schema owner for another role (design D2, "The create right"). A role that
-- can create a schema defines an operator there and puts that schema first on
-- its own path, and a trigger function that names an operator without a schema
-- then runs the role's operator as the schema owner. The set is read from the
-- catalog: the schema owner's trigger functions and SECURITY DEFINER functions
-- in this schema, and each SQL or PL/pgSQL function that a constraint, a column
-- default or an index calls. A function that belongs to an extension, and a C or
-- internal function, is out of the set: the first is not the schema owner's to
-- alter, and the second looks up no names. A function that one of them calls
-- runs under its caller's path.
--
-- A function that already has a search path setting keeps its schemas, in their
-- order: its own migration chose them, and widening them would add a schema that
-- the function never needed. The migration only appends pg_temp when pg_temp is
-- not already last, because a path without it lets the temporary schema be
-- searched first. A pin of pg_catalog alone, as the health proof has, therefore
-- becomes pg_catalog, pg_temp.
--
-- A function with no setting gets the general pin: pg_catalog, then every schema
-- of this migration's own path, then pg_temp. These functions name schema objects
-- without a schema. A schema that another role owns must never enter the general
-- pin: that role could define an operator there. The schema owner, the bootstrap
-- superuser (always role 10) and pg_database_owner are the trusted owners. When
-- the path holds a schema that any other role owns, the migration raises an error
-- that names each such schema and its owner, and the transaction rolls back, so
-- the old schema keeps serving. The operator pays one failed migration job, until
-- the schema's owner is fixed or the schema leaves the migration role's path.
DO $migration$
DECLARE
  target_schema text := current_schema();
  schema_owner oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  trusted_owners oid[] := ARRAY[
    schema_owner, 10::oid, (SELECT oid FROM pg_roles WHERE rolname = 'pg_database_owner')
  ];
  path_schemas text;
  untrusted_schemas text;
  routine record;
BEGIN
  SELECT string_agg(quote_ident(path.name), ', ' ORDER BY path.position),
         string_agg(
           quote_ident(path.name) || ' (owned by ' || quote_ident(pg_get_userbyid(namespace.nspowner)) || ')',
           ', ' ORDER BY path.position
         ) FILTER (WHERE namespace.nspowner <> ALL (trusted_owners))
    INTO path_schemas, untrusted_schemas
  FROM unnest(current_schemas(false)) WITH ORDINALITY AS path(name, position)
  JOIN pg_namespace AS namespace ON namespace.nspname = path.name;
  IF untrusted_schemas IS NOT NULL THEN
    RAISE EXCEPTION 'The migration path holds schemas that another role owns: %. Change the owner of each schema, or take it off the path of the migration role, and run the migration again.',
      untrusted_schemas;
  END IF;

  FOR routine IN
    SELECT proc.proname, pg_get_function_identity_arguments(proc.oid) AS arguments,
           (SELECT substr(setting, length('search_path=') + 1) FROM unnest(proc.proconfig) AS setting
            WHERE setting LIKE 'search_path=%') AS existing_pin
    FROM pg_proc AS proc
    JOIN pg_language AS language ON language.oid = proc.prolang
    WHERE proc.pronamespace = target_schema::regnamespace
      AND proc.proowner = schema_owner
      AND language.lanname NOT IN ('c', 'internal')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend AS membership
        WHERE membership.classid = 'pg_proc'::regclass AND membership.objid = proc.oid
          AND membership.deptype = 'e'
      )
      AND (
        proc.prorettype = 'trigger'::regtype
        OR proc.prosecdef
        OR EXISTS (
          SELECT 1 FROM pg_depend AS caller
          LEFT JOIN pg_class AS caller_index
            ON caller.classid = 'pg_class'::regclass AND caller_index.oid = caller.objid
          WHERE caller.refclassid = 'pg_proc'::regclass AND caller.refobjid = proc.oid
            AND (
              caller.classid IN ('pg_constraint'::regclass, 'pg_attrdef'::regclass)
              OR caller_index.relkind IN ('i', 'I')
            )
        )
      )
  LOOP
    IF routine.existing_pin IS NULL THEN
      EXECUTE format(
        'ALTER FUNCTION %I.%I(%s) SET search_path = %s',
        target_schema, routine.proname, routine.arguments,
        'pg_catalog, ' || coalesce(path_schemas || ', ', '') || 'pg_temp'
      );
    ELSIF routine.existing_pin <> 'pg_temp' AND right(routine.existing_pin, 9) <> ', pg_temp' THEN
      -- PostgreSQL stores the setting as a list that SET accepts as written, with
      -- each schema already quoted where it needs it, so the text goes in unchanged.
      EXECUTE format(
        'ALTER FUNCTION %I.%I(%s) SET search_path = %s',
        target_schema, routine.proname, routine.arguments,
        routine.existing_pin || ', pg_temp'
      );
    END IF;
  END LOOP;
END;
$migration$;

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

-- The build's wait script reads the newest released commit on every poll, so
-- the read walks this index and scans no rows.
CREATE INDEX schema_releases_newest_released_idx
  ON schema_releases (recorded_at DESC) WHERE status = 'released';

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

-- The lock (design D2). Each guard is an AFTER row trigger, so it judges the
-- stored row and the role that ran the statement, whatever a BEFORE trigger did
-- and whichever role a foreign-key action ran as. A WHEN clause on an update
-- guard lists the columns that must not change; no function runs for an update
-- that leaves them alone, such as the Home mint's upsert that changes only
-- updated_at. The grants script gives the web app's role update on the
-- complement of each list. A test asserts that every column of a column-locked
-- table is in exactly one of the two lists, so a new column forces a decision.
-- A one-way column is refused once it holds a value: it changes only from empty.

CREATE TRIGGER exomem_oauth_grants_identity_lock
  AFTER UPDATE ON exomem_oauth_grants
  FOR EACH ROW WHEN (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.user_id IS DISTINCT FROM NEW.user_id
    OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.client_id IS DISTINCT FROM NEW.client_id
    OR OLD.resource IS DISTINCT FROM NEW.resource OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.reviewer_credential_id IS DISTINCT FROM NEW.reviewer_credential_id
    OR OLD.candidate_id IS DISTINCT FROM NEW.candidate_id
    OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id
    OR OLD.assignment_generation IS DISTINCT FROM NEW.assignment_generation
    OR OLD.staged_client_release_id IS DISTINCT FROM NEW.staged_client_release_id
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
  ) EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

CREATE TRIGGER exomem_oauth_token_families_identity_lock
  AFTER UPDATE ON exomem_oauth_token_families
  FOR EACH ROW WHEN (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.grant_id IS DISTINCT FROM NEW.grant_id
    OR OLD.client_id IS DISTINCT FROM NEW.client_id OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.candidate_id IS DISTINCT FROM NEW.candidate_id
    OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id
    OR OLD.assignment_generation IS DISTINCT FROM NEW.assignment_generation
    OR OLD.staged_client_release_id IS DISTINCT FROM NEW.staged_client_release_id
    OR OLD.reviewer_credential_id IS DISTINCT FROM NEW.reviewer_credential_id
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
  ) EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

CREATE TRIGGER exomem_oauth_access_tokens_identity_lock
  AFTER UPDATE ON exomem_oauth_access_tokens
  FOR EACH ROW WHEN (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.access_digest IS DISTINCT FROM NEW.access_digest
    OR OLD.grant_id IS DISTINCT FROM NEW.grant_id OR OLD.family_id IS DISTINCT FROM NEW.family_id
    OR OLD.client_id IS DISTINCT FROM NEW.client_id OR OLD.resource IS DISTINCT FROM NEW.resource
    OR OLD.scopes IS DISTINCT FROM NEW.scopes OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.candidate_id IS DISTINCT FROM NEW.candidate_id
    OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id
    OR OLD.assignment_generation IS DISTINCT FROM NEW.assignment_generation
    OR OLD.staged_client_release_id IS DISTINCT FROM NEW.staged_client_release_id
    OR OLD.reviewer_credential_id IS DISTINCT FROM NEW.reviewer_credential_id
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
  ) EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

CREATE TRIGGER exomem_oauth_refresh_tokens_identity_lock
  AFTER UPDATE ON exomem_oauth_refresh_tokens
  FOR EACH ROW WHEN (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.refresh_digest IS DISTINCT FROM NEW.refresh_digest
    OR OLD.family_id IS DISTINCT FROM NEW.family_id
    OR OLD.parent_refresh_token_id IS DISTINCT FROM NEW.parent_refresh_token_id
    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.candidate_id IS DISTINCT FROM NEW.candidate_id
    OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id
    OR OLD.assignment_generation IS DISTINCT FROM NEW.assignment_generation
    OR OLD.staged_client_release_id IS DISTINCT FROM NEW.staged_client_release_id
    OR OLD.oauth_client_id IS DISTINCT FROM NEW.oauth_client_id
    OR OLD.reviewer_credential_id IS DISTINCT FROM NEW.reviewer_credential_id
    OR (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
  ) EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

CREATE TRIGGER exomem_cloud_service_credentials_identity_lock
  AFTER UPDATE ON exomem_cloud_service_credentials
  FOR EACH ROW WHEN (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
    OR OLD.principal IS DISTINCT FROM NEW.principal
    OR OLD.secret_digest IS DISTINCT FROM NEW.secret_digest
    OR OLD.created_by_principal_digest IS DISTINCT FROM NEW.created_by_principal_digest
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
    OR (OLD.revoked_by_principal_digest IS NOT NULL
        AND NEW.revoked_by_principal_digest IS DISTINCT FROM OLD.revoked_by_principal_digest)
  ) EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- A browser session is the login from which the web app issues every token of Home and
-- of a connected app. The row stays updatable for its use, its checks and its revocation.
-- The older session that it names may only be cleared: the foreign key does that when the
-- older row is deleted, and this trigger then fires as the role that deleted it.
CREATE TRIGGER exomem_sessions_identity_lock
  AFTER UPDATE ON exomem_sessions
  FOR EACH ROW WHEN (
    OLD.id IS DISTINCT FROM NEW.id OR OLD.user_id IS DISTINCT FROM NEW.user_id
    OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
    OR OLD.session_digest IS DISTINCT FROM NEW.session_digest
    OR OLD.csrf_digest IS DISTINCT FROM NEW.csrf_digest
    OR OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
    OR (NEW.rotated_from_session_id IS NOT NULL
        AND OLD.rotated_from_session_id IS DISTINCT FROM NEW.rotated_from_session_id)
    OR OLD.reviewer_credential_id IS DISTINCT FROM NEW.reviewer_credential_id
    OR OLD.candidate_id IS DISTINCT FROM NEW.candidate_id
    OR OLD.assignment_id IS DISTINCT FROM NEW.assignment_id
    OR OLD.assignment_generation IS DISTINCT FROM NEW.assignment_generation
    OR OLD.staged_client_release_id IS DISTINCT FROM NEW.staged_client_release_id
    OR OLD.oauth_client_id IS DISTINCT FROM NEW.oauth_client_id
    OR OLD.authenticated_at IS DISTINCT FROM NEW.authenticated_at
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
  ) EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- Clients, tenants and cells stay updatable except for the one identity column or two.
CREATE TRIGGER exomem_oauth_clients_identity_lock
  AFTER UPDATE ON exomem_oauth_clients
  FOR EACH ROW WHEN (OLD.id IS DISTINCT FROM NEW.id OR OLD.client_id IS DISTINCT FROM NEW.client_id)
  EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

CREATE TRIGGER exomem_tenants_identity_lock
  AFTER UPDATE ON exomem_tenants
  FOR EACH ROW WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id)
  EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- The gateway reaches a cell through cell.tenant_id, so a cell row that moves to another
-- tenant sends that tenant's traffic to this cell. cell_id names the cell that cellctl runs.
CREATE TRIGGER exomem_cloud_cells_identity_lock
  AFTER UPDATE ON exomem_cloud_cells
  FOR EACH ROW WHEN (OLD.cell_id IS DISTINCT FROM NEW.cell_id OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id)
  EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- No code deletes a grant, client, tenant, user, service credential, reviewer
-- credential or cell row: a cell ends as desired_state 'deleted', and no role
-- holds delete on cells. A truncate that cascades from another table fires the same guard.
DO $migration$
DECLARE
  locked_table text;
BEGIN
  FOREACH locked_table IN ARRAY ARRAY[
    'exomem_oauth_grants', 'exomem_oauth_clients', 'exomem_tenants', 'exomem_users',
    'exomem_cloud_service_credentials', 'exomem_marketplace_reviewer_credentials',
    'exomem_cloud_cells'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER DELETE ON %I FOR EACH ROW EXECUTE FUNCTION exomem_refuse_unless_schema_owner()',
      locked_table || '_delete_lock', locked_table
    );
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION exomem_refuse_unless_schema_owner()',
      locked_table || '_truncate_lock', locked_table
    );
  END LOOP;
END;
$migration$;

-- Idempotent least-privilege grants for the Exomem Cloud control plane
-- (design D7). This script is the single implementation of:
--
-- 1. Schema-wide `substrate_app` DML (D7): "substrate_app receives SELECT,
--    INSERT, UPDATE and DELETE on every table in the public schema except
--    schema_migrations, and
--    USAGE and SELECT on every sequence. ALTER DEFAULT PRIVILEGES FOR ROLE
--    substrate_owner extends the same grants to tables and sequences
--    created by later migrations. The exceptions are C1 through C1d and C5."
-- 2. The C1 privilege table in the companion Exomem design's "Shared
--    contracts with Substrate" section (`adopt-exomem-cloud-plain-cells/design.md`):
--
--   | Role            | SELECT                          | INSERT / UPDATE |
--   |-----------------|----------------------------------|------------------|
--   | substrate_app   | every C1-C1d column              | insert C1 identity and desired columns; update C1 desired columns, cancellation_notice_sent_at, C1b, and C1d paused, error_code, held_cell_id |
--   | exomem_cellctl  | every C1 column, C1b, C1c, C1d   | update C1 observed columns only; insert and update C1c; update C1d paused, error_code, held_cell_id, last_good_image, updated_at |
--   | exomem_gateway  | C1 cell_id, tenant_id, desired_state | none on C1-C1d; insert and update the rate-limit buckets |
--
--    Outside C1, exomem_gateway also writes each app's last-use time in
--    exomem_oauth_grant_usage and reads the operator's service notices (each
--    its own block below).
--
--    "The script revokes substrate_app's schema-wide grants on those four
--    tables and then applies the exact table. That makes the script the
--    single implementation of the C1 table, and a rerun converges to the
--    same state." (D7)
-- 3. exomem_gateway's column-scoped SELECT on exactly the OAuth tables and
--    columns `findCloudOAuthAccessToken` (cloud-oauth.ts) reads (security
--    review finding 3) -- the gateway connects to Postgres directly with
--    its own role and runs that lookup itself.
--
-- 4. The identity lock (section 1b below): the exceptions to the schema-wide
--    grant in 1. substrate_app loses delete on grants, clients, tenants, users,
--    service credentials and reviewer credentials, and update on every column
--    of browser sessions, token families, access tokens, refresh tokens, grants
--    and service credentials except the ones its flows change. It reads schema_releases
--    and writes nothing there. The script also revokes the trigger right on
--    every table in the schema from every role but the table's owner. The
--    guards in migration 0131 hold whatever this script grants.
--
-- 5. substrate_observer, a read-only role for daily checks (the last block below).
--    It gets select on named columns and nothing else: no secret, token digest,
--    e-mail text or address.
--
-- Applied by the migration runner (scripts/migrate.ts) after every run --
-- including one against a migrationsDir that never creates the Cloud
-- tables at all, as the runner's own generic-runner tests do -- and by the
-- cutover runbook after restore. Every block below checks that both the
-- granting role and the target table/role exist, so this script is a no-op
-- ahead of either precondition rather than failing the whole run: an
-- unreached IF branch is never planned, so a GRANT or REVOKE naming a role
-- or table that does not yet exist in this database causes no error. Every
-- grant is a plain idempotent GRANT, so a second run changes nothing.
--
-- `current_schema()`, not a hardcoded `public`: in production that resolves
-- to `public` (the ordinary search_path), and in a test that runs this
-- script against a per-test schema via `-c search_path=<schema>,public`, it
-- resolves to that schema -- the same one every unqualified CREATE TABLE in
-- migrations/*.sql lands in.

DO $$
DECLARE
  target_schema text := current_schema();
  cloud_role text;
  cloud_table text;
  oauth_table text;
  lock_table text;
  lock_columns text[];
  lock_column_list text;
  lock_holder record;
  lock_role text;
BEGIN
  -- 1. Schema-wide substrate_app DML, plus default privileges for whatever a
  -- later migration creates. Guarded on substrate_app existing so a database
  -- that has provisioned no Cloud roles at all (e.g. most of this repo's own
  -- non-grants tests) sees no behaviour change.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO substrate_app',
      target_schema
    );
    EXECUTE format(
      'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO substrate_app',
      target_schema
    );
    -- schema_migrations belongs to the migration runner (D7). No runtime
    -- code reads it, so the schema-wide grant just above is taken back from
    -- it on every run.
    IF to_regclass('schema_migrations') IS NOT NULL THEN
      REVOKE ALL ON schema_migrations FROM substrate_app;
    END IF;
  END IF;

  IF to_regclass(format('%I.exomem_cloud_writer_fences', target_schema)) IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_writer_fences FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_writer_fences FROM %I', cloud_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_executor') THEN
      GRANT SELECT ON exomem_cloud_writer_fences TO exomem_executor;
      GRANT INSERT (writer_id, attempt_id, previous_writer_id, cell_id, operation, manual_restore,
        storage_binding_id, permit_until, undo_evidence_id)
        ON exomem_cloud_writer_fences TO exomem_executor;
      GRANT UPDATE (worker_pod_uid, worker_account_uid, grant_id, grant_process_nonce, grant_receipt,
        unmount_evidence_id, closed_at, replacement_writer_id)
        ON exomem_cloud_writer_fences TO exomem_executor;
    END IF;
  END IF;

  -- The executor alone records which provider volume a storage binding names; no other role reads it.
  IF to_regclass(format('%I.exomem_cloud_storage_bindings', target_schema)) IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_storage_bindings FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_storage_bindings FROM %I', cloud_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_executor') THEN
      GRANT SELECT ON exomem_cloud_storage_bindings TO exomem_executor;
      GRANT INSERT (storage_binding_id, cell_id, previous_binding_id, provider, csi_volume_handle,
        physical_uuid, lineage, namespace_uid, claim_uid, volume_uid)
        ON exomem_cloud_storage_bindings TO exomem_executor;
      GRANT UPDATE (replacement_binding_id) ON exomem_cloud_storage_bindings TO exomem_executor;
    END IF;
  END IF;

  -- Only Substrate can record or confirm an operator restore request.
  IF to_regclass(format('%I.exomem_cloud_restore_requests', target_schema)) IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_restore_requests FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_restore_requests FROM %I', cloud_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      REVOKE ALL ON exomem_cloud_restore_requests FROM substrate_app;
      GRANT SELECT, INSERT ON exomem_cloud_restore_requests TO substrate_app;
      GRANT UPDATE (confirmed_at, retired_at) ON exomem_cloud_restore_requests TO substrate_app;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_restore_requests'
          AND column_name = 'cancelled_at'
      ) THEN
        GRANT UPDATE (cancelled_at) ON exomem_cloud_restore_requests TO substrate_app;
      END IF;
      GRANT EXECUTE ON FUNCTION exomem_prune_restore_previews() TO substrate_app;
      -- Substrate reads the journal only through this function, so the journal itself stays closed to it.
      IF to_regprocedure(format(
        '%I.exomem_read_restore_permission_basis(uuid, bigint, text, uuid, uuid, uuid, uuid)', target_schema
      )) IS NOT NULL THEN
        GRANT EXECUTE ON FUNCTION exomem_read_restore_permission_basis(uuid, bigint, text, uuid, uuid, uuid, uuid)
          TO substrate_app;
      END IF;
    END IF;
  END IF;

  -- ALTER DEFAULT PRIVILEGES FOR ROLE substrate_owner: guarded on the role
  -- existing (D7 round item 1). Must be run by substrate_owner itself or a
  -- superuser -- both are true of every path that applies this script
  -- (migrations run as substrate_owner through DATABASE_MIGRATION_URL, or as
  -- a superuser in a simpler local rehearsal).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_owner')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE substrate_owner IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO substrate_app',
      target_schema
    );
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE substrate_owner IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO substrate_app',
      target_schema
    );
  END IF;

  -- 1b. Identity lock, issuance log and download tickets (lock-cloud-identity-rows-and-record-issuance).
  -- Each part takes rights back from the schema-wide grant above, so it
  -- runs after it. Guards in the migrations hold whatever this section
  -- gives; the rights are the first control and the guards the second.
  --
  -- schema_releases: the web app's build reads its schema release and nothing
  -- else touches the table from the web deployment. The migration job writes
  -- it as the schema owner.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app')
     AND to_regclass('schema_releases') IS NOT NULL THEN
    REVOKE ALL ON schema_releases FROM substrate_app;
    GRANT SELECT ON schema_releases TO substrate_app;
  END IF;

  -- Identity lock (design D2). The web app's role loses delete on the tables
  -- whose rows it never deletes, and update on every column of the six
  -- column-locked tables that its flows do not change. Insert stays whole-table:
  -- an insert is the recorded operation. Each right is granted only when its
  -- table and column exist, because a partial upgrade runs this script too. The
  -- migration's guards hold when these rights are wrong, and a test asserts that
  -- each column of a column-locked table is either in a list here or in its
  -- guard's list, never both and never neither.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
    FOREACH lock_table IN ARRAY ARRAY[
      'exomem_oauth_grants', 'exomem_oauth_clients', 'exomem_tenants', 'exomem_users',
      'exomem_cloud_service_credentials', 'exomem_marketplace_reviewer_credentials'
    ] LOOP
      IF to_regclass(lock_table) IS NOT NULL THEN
        EXECUTE format('REVOKE DELETE ON %I FROM substrate_app', lock_table);
      END IF;
    END LOOP;

    -- Column-locked tables: the changeable columns only.
    FOR lock_table, lock_columns IN
      SELECT * FROM (VALUES
        ('exomem_oauth_grants', ARRAY['scopes', 'refresh_allowed', 'authorization_transaction_id',
          'updated_at', 'revoked_at', 'client_context_override']),
        ('exomem_oauth_token_families', ARRAY['revoked_at', 'revoked_reason']),
        ('exomem_oauth_access_tokens', ARRAY['revoked_at']),
        ('exomem_oauth_refresh_tokens', ARRAY['consumed_at']),
        ('exomem_cloud_service_credentials', ARRAY['revoked_at', 'revoked_by_principal_digest']),
        ('exomem_sessions', ARRAY['last_seen_at', 'revoked_at', 'auth_methods', 'factor_checked_at',
          'factor_check_misses', 'sign_in_check_used_at'])
      ) AS locked(table_name, column_names)
    LOOP
      IF to_regclass(lock_table) IS NOT NULL THEN
        EXECUTE format('REVOKE UPDATE ON %I FROM substrate_app', lock_table);
        SELECT string_agg(quote_ident(column_name), ', ') INTO lock_column_list
        FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = lock_table
          AND column_name = ANY (lock_columns);
        IF lock_column_list IS NOT NULL THEN
          EXECUTE format('GRANT UPDATE (%s) ON %I TO substrate_app', lock_column_list, lock_table);
        END IF;
      END IF;
    END LOOP;

    -- Clients and tenants: every column except the identity columns.
    FOR lock_table, lock_columns IN
      SELECT * FROM (VALUES
        ('exomem_oauth_clients', ARRAY['id', 'client_id']),
        ('exomem_tenants', ARRAY['owner_user_id'])
      ) AS locked(table_name, column_names)
    LOOP
      IF to_regclass(lock_table) IS NOT NULL THEN
        EXECUTE format('REVOKE UPDATE ON %I FROM substrate_app', lock_table);
        SELECT string_agg(quote_ident(column_name), ', ') INTO lock_column_list
        FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = lock_table
          AND column_name <> ALL (lock_columns);
        IF lock_column_list IS NOT NULL THEN
          EXECUTE format('GRANT UPDATE (%s) ON %I TO substrate_app', lock_column_list, lock_table);
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- Issuance log (design D5, D6, D12). The web app's, the gateway's and the
  -- controller's roles hold nothing on the log or on the sequence that numbers
  -- its records. The guard refuses their writes whatever they hold, and the
  -- recording and prune functions write as the schema owner. The audit role
  -- reads the log and the columns that its checks compare, and nothing else.
  IF to_regclass('exomem_cloud_issuance_log') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_issuance_log FROM PUBLIC;
    FOREACH lock_role IN ARRAY ARRAY['substrate_app', 'exomem_gateway', 'exomem_cellctl', 'substrate_audit'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = lock_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_issuance_log FROM %I', lock_role);
        EXECUTE format(
          'REVOKE ALL ON SEQUENCE %s FROM %I',
          pg_get_serial_sequence('exomem_cloud_issuance_log', 'id'), lock_role
        );
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_audit') THEN
      GRANT SELECT ON exomem_cloud_issuance_log TO substrate_audit;
      -- The columns that the runbook's checks compare with the log: each credential
      -- table's identifier and creation time, and the tenant's owner.
      FOREACH lock_table IN ARRAY ARRAY[
        'exomem_oauth_token_families', 'exomem_oauth_access_tokens', 'exomem_oauth_refresh_tokens',
        'exomem_cloud_service_credentials', 'exomem_cloud_download_tickets', 'exomem_sessions'
      ] LOOP
        IF to_regclass(lock_table) IS NOT NULL THEN
          EXECUTE format('REVOKE ALL ON %I FROM substrate_audit', lock_table);
          EXECUTE format('GRANT SELECT (id, created_at) ON %I TO substrate_audit', lock_table);
        END IF;
      END LOOP;
      IF to_regclass('exomem_tenants') IS NOT NULL THEN
        REVOKE ALL ON exomem_tenants FROM substrate_audit;
        GRANT SELECT (id, owner_user_id) ON exomem_tenants TO substrate_audit;
      END IF;
    END IF;
  END IF;

  -- Download ticket rows (design D8): the web app stores and prunes them, the
  -- gateway reads the three columns that it matches a ticket by, and no update
  -- is granted. The migration's guard refuses an update whatever is granted.
  IF to_regclass('exomem_cloud_download_tickets') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_download_tickets FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      REVOKE ALL ON exomem_cloud_download_tickets FROM substrate_app;
      GRANT SELECT, INSERT, DELETE ON exomem_cloud_download_tickets TO substrate_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_gateway') THEN
      REVOKE ALL ON exomem_cloud_download_tickets FROM exomem_gateway;
      GRANT SELECT (family_id, path_sha256, expires_at) ON exomem_cloud_download_tickets TO exomem_gateway;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_cellctl') THEN
      REVOKE ALL ON exomem_cloud_download_tickets FROM exomem_cellctl;
    END IF;
  END IF;

  -- PostgreSQL gives PUBLIC execute on every new function. The guard, the
  -- recording function and the two cell-related trigger functions need no
  -- grant: PostgreSQL checks the right when a trigger is created, not when it
  -- fires, and only the schema owner creates these triggers. Only the web app's
  -- role may call the prune function, and the reconcile job does so.
  IF to_regprocedure('exomem_refuse_unless_schema_owner()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION exomem_refuse_unless_schema_owner() FROM PUBLIC;
  END IF;
  IF to_regprocedure('exomem_record_issuance()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION exomem_record_issuance() FROM PUBLIC;
  END IF;
  IF to_regprocedure('exomem_revoke_service_credentials_of_cell()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION exomem_revoke_service_credentials_of_cell() FROM PUBLIC;
  END IF;
  IF to_regprocedure('exomem_require_live_cell_for_service_credential()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION exomem_require_live_cell_for_service_credential() FROM PUBLIC;
  END IF;
  IF to_regprocedure('exomem_prune_issuance_log()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION exomem_prune_issuance_log() FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      GRANT EXECUTE ON FUNCTION exomem_prune_issuance_log() TO substrate_app;
    END IF;
  END IF;
  FOREACH lock_role IN ARRAY ARRAY['substrate_app', 'exomem_gateway', 'exomem_cellctl', 'substrate_audit'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = lock_role) THEN
      IF to_regprocedure('exomem_refuse_unless_schema_owner()') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION exomem_refuse_unless_schema_owner() FROM %I', lock_role);
      END IF;
      IF to_regprocedure('exomem_record_issuance()') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION exomem_record_issuance() FROM %I', lock_role);
      END IF;
      IF to_regprocedure('exomem_revoke_service_credentials_of_cell()') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION exomem_revoke_service_credentials_of_cell() FROM %I', lock_role);
      END IF;
      IF to_regprocedure('exomem_require_live_cell_for_service_credential()') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION exomem_require_live_cell_for_service_credential() FROM %I', lock_role);
      END IF;
      IF lock_role <> 'substrate_app' AND to_regprocedure('exomem_prune_issuance_log()') IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION exomem_prune_issuance_log() FROM %I', lock_role);
      END IF;
    END IF;
  END LOOP;

  -- The trigger right stays with the table's owner. A role that holds it on one
  -- table can run its own code as the schema owner, and no guard holds against
  -- that. Take it from PUBLIC and from every other role, on every table of the
  -- schema, on every run. No flow creates a trigger; a tool that needs the right
  -- fails until a reviewed change names it.
  FOR lock_holder IN
    SELECT DISTINCT relation.oid::regclass::text AS table_name, acl.grantee
    FROM pg_class AS relation, aclexplode(relation.relacl) AS acl
    WHERE relation.relnamespace = target_schema::regnamespace
      AND relation.relkind IN ('r', 'p')
      AND acl.privilege_type = 'TRIGGER'
      AND acl.grantee <> relation.relowner
  LOOP
    EXECUTE format(
      'REVOKE TRIGGER ON %s FROM %s',
      lock_holder.table_name,
      CASE WHEN lock_holder.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(lock_holder.grantee)) END
    );
  END LOOP;

  -- 2. C1-C1d, C5 and C6 are the exceptions to the schema-wide grant above: revoke
  -- whatever it (and PUBLIC) just gave every role on these four tables, then
  -- apply the exact C1 privilege table below. A rerun of this whole script
  -- therefore always converges to the same state, never accumulating a
  -- wider grant than the table names.
  IF to_regclass('exomem_cloud_cells') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_cells, exomem_cloud_settings, exomem_cloud_capacity, exomem_cloud_rollout
      FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format(
          'REVOKE ALL ON exomem_cloud_cells, exomem_cloud_settings, exomem_cloud_capacity, exomem_cloud_rollout FROM %I',
          cloud_role
        );
      END IF;
    END LOOP;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app')
     AND to_regclass('exomem_cloud_cells') IS NOT NULL THEN
    GRANT SELECT ON exomem_cloud_cells, exomem_cloud_settings, exomem_cloud_capacity, exomem_cloud_rollout
      TO substrate_app;
    GRANT INSERT (cell_id, tenant_id, storage_gib, rollout_priority, desired_state, desired_image)
      ON exomem_cloud_cells TO substrate_app;
    GRANT UPDATE (desired_state, desired_image) ON exomem_cloud_cells TO substrate_app;
    -- Migration 0071 establishes desired-size changes and their capacity receipts.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'observed_storage_pvc_uid'
    ) THEN
      GRANT UPDATE (storage_gib) ON exomem_cloud_cells TO substrate_app;
    END IF;
    -- Migration 0057 (item 5 / task 3.7): the cancellation-notice-sent claim
    -- column, now reflected in the design's C1 privilege table above. Guarded
    -- on the COLUMN's own existence, not just the table's: 0057 lands one
    -- migration after exomem_cloud_cells itself (0056), and grants run after
    -- every migration invocation -- including one that, like
    -- migration-upgrade.integration.test.ts, deliberately stops partway
    -- through an upgrade path -- so a column-list GRANT naming a column the
    -- table does not yet have would otherwise fail the whole script.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'cancellation_notice_sent_at'
    ) THEN
      GRANT UPDATE (cancellation_notice_sent_at) ON exomem_cloud_cells TO substrate_app;
    END IF;
    -- Migration 0084: the signed deletion grant, written in the transaction
    -- that deletes the cell. exomem_cellctl reads it with its table SELECT and
    -- holds no write, and no role writes deletion_stopped_at -- the 0084
    -- trigger sets it, as 0056's trigger sets updated_at. Guarded on the
    -- column's own existence, as 0057's grant is.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'deletion_grant'
    ) THEN
      GRANT UPDATE (deletion_grant) ON exomem_cloud_cells TO substrate_app;
    END IF;
    GRANT INSERT, UPDATE ON exomem_cloud_settings TO substrate_app;
    GRANT UPDATE (paused, error_code, held_cell_id) ON exomem_cloud_rollout TO substrate_app;
    -- exomem_tenants and its mirror columns (reconcileCloudCellDesiredState,
    -- cloud-lifecycle.ts) are not C1-C1d and are not an exception to the
    -- schema-wide grant above -- the narrow column-scoped grants this round
    -- used to carry here are gone; the schema-wide grant already covers them.
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_cellctl')
     AND to_regclass('exomem_cloud_cells') IS NOT NULL THEN
    GRANT SELECT ON exomem_cloud_cells, exomem_cloud_settings, exomem_cloud_capacity, exomem_cloud_rollout
      TO exomem_cellctl;
    GRANT UPDATE (
      observed_generation, observed_state, observed_image, ready, last_error_code, observed_at,
      node, volume_id, last_backup_at, last_backup_snapshot,
      backup_key_wrapped, backup_key_version, b2_key_id, b2_key_wrapped, b2_key_version,
      hold_kind, hold_started_at
    ) ON exomem_cloud_cells TO exomem_cellctl;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'cell_root_key_wrapped'
    ) THEN
      GRANT UPDATE (cell_root_key_wrapped, cell_root_key_version, content_keys_retired_at,
        last_live_key_destroyed_at, key_retention_sources, keys_expire_at, custody_observation,
        relocation_target_storage_class, relocation_old_volume_id, relocation_accepted_at)
        ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    -- Migration 0059 (move-cloud-cells-to-local-storage D10): the size cellctl
    -- grew a local cell's volume to, an observed column the Exomem design's
    -- C1 contract lists. Guarded on the column's own existence, as 0057's
    -- grant is, since grants also run after a partial upgrade.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'grown_storage_gib'
    ) THEN
      GRANT UPDATE (grown_storage_gib) ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    -- Migration 0066: the disk use cellctl measures, an observed column group.
    -- Guarded on the column's own existence, as 0057's and 0059's grants are.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'used_bytes'
    ) THEN
      GRANT UPDATE (used_bytes, filesystem_bytes, usage_observed_at) ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    -- Migration 0096: the vault and media storage figures cellctl reads from the cell, an
    -- observed column group. The grant lives here for the reason 0081's does: the REVOKE above
    -- runs after every migration.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'media_usage_observed_at'
    ) THEN
      GRANT UPDATE (vault_used_bytes, media_used_bytes, media_allowance_bytes, media_usage_observed_at)
        ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    -- Migration 0100: what cellctl's listings observed after a deletion, an observed column
    -- group. The grant lives here for the reason 0096's does.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'node_snapshots_cleared_at'
    ) THEN
      GRANT UPDATE (backup_hidden_at, backup_absent_at, node_snapshots_cleared_at)
        ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'observed_storage_pvc_uid'
    ) THEN
      GRANT UPDATE (
        observed_storage_pvc_uid, observed_storage_pvc_version, observed_storage_capacity_bytes,
        observed_storage_generation, observed_storage_at
      ) ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    -- Migration 0079: effective import limits are a controller observation.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'import_limits'
    ) THEN
      GRANT UPDATE (import_limits) ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    -- Migration 0123: the namespace cellctl chose for the cell, an observed column. Only cellctl
    -- writes it, so substrate_app and the gateway can never name the namespace a URL points at.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'namespace'
    ) THEN
      GRANT UPDATE (namespace) ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    -- Migration 0081: cellctl mints each media key bundle and wraps it under the cell root.
    -- The grant lives here, not in the migration, because the REVOKE above runs after every migration.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'media_key_wrapped'
    ) THEN
      GRANT UPDATE (media_key_wrapped, media_key_version) ON exomem_cloud_cells TO exomem_cellctl;
    END IF;
    GRANT INSERT, UPDATE ON exomem_cloud_capacity TO exomem_cellctl;
    GRANT UPDATE (paused, error_code, held_cell_id, last_good_image, updated_at)
      ON exomem_cloud_rollout TO exomem_cellctl;
  END IF;

  -- Migration 0085 (automate-cloud-releases D1): the image history is
  -- append-only. substrate_app records a digest and never rewrites or deletes
  -- one, which is what keeps a withdrawn release from being set again;
  -- exomem_cellctl reads it to map an image to its release; the gateway has
  -- nothing on it.
  IF to_regclass('exomem_cloud_image_history') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_image_history FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_image_history FROM %I', cloud_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      GRANT SELECT, INSERT ON exomem_cloud_image_history TO substrate_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_cellctl') THEN
      GRANT SELECT ON exomem_cloud_image_history TO exomem_cellctl;
    END IF;
  END IF;

  -- The record of image changes (migration 0133). Its trigger function writes it as
  -- the schema owner, so no service role holds anything on it or on its id sequence.
  -- Only the audit role reads it here; the observer's rights are in the last block.
  IF to_regclass('exomem_cloud_image_changes') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_image_changes FROM PUBLIC;
    REVOKE ALL ON FUNCTION exomem_record_image_change() FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway', 'substrate_audit'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_image_changes FROM %I', cloud_role);
        EXECUTE format('REVOKE ALL ON FUNCTION exomem_record_image_change() FROM %I', cloud_role);
        EXECUTE format(
          'REVOKE ALL ON SEQUENCE %s FROM %I',
          pg_get_serial_sequence('exomem_cloud_image_changes', 'id'), cloud_role
        );
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_audit') THEN
      GRANT SELECT ON exomem_cloud_image_changes TO substrate_audit;
    END IF;
  END IF;

  -- The issuance entries (migration 0120) are append-only and written only by
  -- the migration's triggers. substrate_app reads them for the access log, and
  -- nothing else may touch them or their id sequence. This block sits in the
  -- same script as the schema-wide grant above, so no commit leaves substrate_app
  -- with write rights on the table.
  IF to_regclass('exomem_cloud_issued_entries') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_issued_entries FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_issued_entries FROM %I', cloud_role);
        EXECUTE format(
          'REVOKE ALL ON SEQUENCE %s FROM %I',
          pg_get_serial_sequence('exomem_cloud_issued_entries', 'id'),
          cloud_role
        );
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      GRANT SELECT ON exomem_cloud_issued_entries TO substrate_app;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_gateway')
     AND to_regclass('exomem_cloud_cells') IS NOT NULL THEN
    GRANT SELECT (cell_id, tenant_id, desired_state) ON exomem_cloud_cells TO exomem_gateway;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'rekey_new_cell_id'
    ) THEN
      GRANT SELECT (rekey_new_cell_id, rekey_retry_at) ON exomem_cloud_cells TO exomem_gateway;
    END IF;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'import_serving_pod_uid'
    ) THEN
      GRANT SELECT (import_storage_binding_id, import_serving_pod_uid, import_serving_pod_ip,
        import_serving_registration_id, import_serving_reply_key, import_serving_reply_until)
        ON exomem_cloud_cells TO exomem_gateway;
    END IF;
    -- Migration 0123: the gateway builds the cell's address from the stored namespace.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'namespace'
    ) THEN
      GRANT SELECT (namespace) ON exomem_cloud_cells TO exomem_gateway;
    END IF;
  END IF;

  -- The account-to-cell mapping is executable only by the two roles whose queries call it.
  -- It reads no lock-table row; the cell columns it reads have their own grants above.
  IF to_regprocedure('exomem_cloud_active_cell_id(uuid)') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_cloud_active_cell_id(uuid) FROM PUBLIC', target_schema);
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_cloud_active_cell_id(uuid) FROM %I', target_schema, cloud_role);
      END IF;
    END LOOP;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.exomem_cloud_active_cell_id(uuid) TO %I', target_schema, cloud_role);
      END IF;
    END LOOP;
  END IF;

  -- Tenant-lock records are control-plane only. The gateway reads the cell marker columns above
  -- and, for the account notice, a few columns of the wait and Home notice tables (granted with
  -- the bearer lookup's columns below); it writes no lock table. Substrate registers keys,
  -- consumes challenges and advances statement generations, and nobody deletes through the
  -- application role.
  FOREACH cloud_table IN ARRAY ARRAY['exomem_tenant_lock_keys', 'exomem_tenant_lock_challenges'] LOOP
    IF to_regclass(cloud_table) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', cloud_table);
      FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
          EXECUTE format('REVOKE ALL ON %I FROM %I', cloud_table, cloud_role);
        END IF;
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
        EXECUTE format('GRANT SELECT, INSERT ON %I TO substrate_app', cloud_table);
        IF cloud_table = 'exomem_tenant_lock_keys' THEN
          EXECUTE format('GRANT UPDATE (ceremony_public_key, ceremony_key_registered_at, key_check_value, mode_statement_generation, first_tenant_locked_statement_at, saved_code_confirmed_at, enable_notice_queued_at, updated_at) ON %I TO substrate_app', cloud_table);
        ELSE
          EXECUTE format('GRANT UPDATE (consumed_at) ON %I TO substrate_app', cloud_table);
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Wrap ciphertexts and the password failure budget are control-plane only. The application
  -- enrols, serves and deletes wraps; the only wrap update is the first statement's application of
  -- a pending sign-in code key, never the ciphertext. It spends and returns password-check units
  -- through the failure row's budget columns, never its tenant key. Home notices are inserted and
  -- read by the application, which may mark only their seen time. Controller and gateway hold
  -- nothing on these tables.
  FOREACH cloud_table IN ARRAY ARRAY['exomem_tenant_lock_wraps', 'exomem_tenant_lock_password_failures', 'exomem_tenant_lock_home_notices'] LOOP
    IF to_regclass(cloud_table) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', cloud_table);
      FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
          EXECUTE format('REVOKE ALL ON %I FROM %I', cloud_table, cloud_role);
        END IF;
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
        IF cloud_table = 'exomem_tenant_lock_wraps' THEN
          EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I TO substrate_app', cloud_table);
          EXECUTE format('GRANT UPDATE (code_key_id, pending_code_key_kind, pending_code_key_version, pending_code_key_public_key) ON %I TO substrate_app', cloud_table);
        ELSIF cloud_table = 'exomem_tenant_lock_password_failures' THEN
          EXECUTE format('GRANT SELECT, INSERT ON %I TO substrate_app', cloud_table);
          EXECUTE format('GRANT UPDATE (cell_id, window_started_at, failures, paused_until, notice_queued_at, updated_at) ON %I TO substrate_app', cloud_table);
        ELSE
          EXECUTE format('GRANT SELECT, INSERT ON %I TO substrate_app', cloud_table);
          EXECUTE format('GRANT UPDATE (seen_at) ON %I TO substrate_app', cloud_table);
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Notified waits (migration 0121) are control-plane only. The application starts, cancels,
  -- matures, uses and expires a wait through its state columns; it never rewrites a wait's
  -- operation or times, and nobody deletes through the application role.
  IF to_regclass('exomem_tenant_lock_waits') IS NOT NULL THEN
    REVOKE ALL ON exomem_tenant_lock_waits FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_tenant_lock_waits FROM %I', cloud_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      GRANT SELECT ON exomem_tenant_lock_waits TO substrate_app;
      -- requested_at and state come from the defaults: a backdated or pre-matured row would
      -- pass the 72-hour floor without the wait.
      GRANT INSERT (cell_id, tenant_id, operation, due_at, closes_at, start_notified_at)
        ON exomem_tenant_lock_waits TO substrate_app;
      GRANT UPDATE (state, cancel_reason, ended_at, due_notified_at)
        ON exomem_tenant_lock_waits TO substrate_app;
    END IF;
  END IF;

  -- C5 exists only after migration 0060. Revoke inherited table grants before
  -- applying request/observation column grants, including on upgrade reruns.
  IF to_regclass('exomem_cloud_imports') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_imports FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_imports FROM %I', cloud_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_gateway') AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_imports'
        AND column_name = 'recipient_lookup_until'
    ) THEN
      GRANT SELECT (import_id, cell_id, import_storage_binding_id, requested_state, observed_state,
        recipient_lookup_until) ON exomem_cloud_imports TO exomem_gateway;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      GRANT SELECT ON exomem_cloud_imports TO substrate_app;
      GRANT INSERT (import_id, cell_id, kind, declared_bytes, declared_files, requested_state,
        part_etags, ciphertext_sha256, ciphertext_bytes) ON exomem_cloud_imports TO substrate_app;
      -- Migration 0079: admission records the immutable requirement at INSERT only.
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_imports'
          AND column_name = 'required_storage_gib'
      ) THEN
        GRANT INSERT (required_storage_gib) ON exomem_cloud_imports TO substrate_app;
      END IF;
      GRANT UPDATE (requested_state, part_etags, ciphertext_sha256, ciphertext_bytes)
        ON exomem_cloud_imports TO substrate_app;
      -- Migration 0082: the signed grant, written when the upload completes. exomem_cellctl reads
      -- it with its table SELECT and holds no write on it.
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_imports'
          AND column_name = 'operation_grant'
      ) THEN
        GRANT UPDATE (operation_grant) ON exomem_cloud_imports TO substrate_app;
      END IF;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_imports'
          AND column_name = 'verified_recipient'
      ) THEN
        GRANT INSERT (import_storage_binding_id) ON exomem_cloud_imports TO substrate_app;
        GRANT UPDATE (verified_recipient, verified_recipient_registration_id, recipient_lookup_until)
          ON exomem_cloud_imports TO substrate_app;
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_cellctl') THEN
      GRANT SELECT ON exomem_cloud_imports TO exomem_cellctl;
      GRANT UPDATE (recipient, upload_id, part_urls, urls_expire_at, observed_state, error_code)
        ON exomem_cloud_imports TO exomem_cellctl;
      -- Guard each Job-report column so grants also work during a partial upgrade.
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_imports'
          AND column_name = 'staged_files'
      ) THEN
        GRANT UPDATE (staged_files) ON exomem_cloud_imports TO exomem_cellctl;
      END IF;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_imports'
          AND column_name = 'staged_bytes'
      ) THEN
        GRANT UPDATE (staged_bytes) ON exomem_cloud_imports TO exomem_cellctl;
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_executor') AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
      AND column_name = 'import_serving_registration_id'
  ) THEN
    GRANT SELECT (cell_id, import_storage_binding_id, import_serving_pod_uid,
      import_serving_registration_id, import_serving_reply_key, import_serving_reply_until)
      ON exomem_cloud_cells TO exomem_executor;
    GRANT UPDATE (import_serving_registration_id, import_serving_reply_key, import_serving_reply_until)
      ON exomem_cloud_cells TO exomem_executor;
    -- Migration 0103: the executor alone enrols a cell for protected imports. It moves the legacy fence,
    -- binds the cell's storage and records the serving Pod. These grants live here, not in the migration,
    -- because the REVOKE on exomem_cloud_cells above runs after every migration.
    GRANT UPDATE (legacy_imports_fenced_at, legacy_import_retirement_evidence_id, import_storage_binding_id,
      import_serving_pod_uid, import_serving_pod_ip)
      ON exomem_cloud_cells TO exomem_executor;
    -- The enrolment guard runs with its caller's privileges and reads exactly these import columns.
    GRANT SELECT (cell_id, recipient, import_storage_binding_id, observed_state, requested_state)
      ON exomem_cloud_imports TO exomem_executor;
    GRANT EXECUTE ON FUNCTION exomem_clear_retired_import_recipients(text) TO exomem_executor;
    -- Migration 0115: after the executor removes every protected export object of a deleted cell it stamps
    -- the cell. Like the enrolment grants above, these live here because the REVOKE on cells runs later.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_cloud_cells'
        AND column_name = 'protected_exports_purged_at'
    ) THEN
      GRANT SELECT (desired_state, encrypted_exports_enrolled_at, protected_exports_purged_at)
        ON exomem_cloud_cells TO exomem_executor;
      GRANT UPDATE (protected_exports_purged_at) ON exomem_cloud_cells TO exomem_executor;
    END IF;
  END IF;

  -- C6 exists only after migration 0066. Like C5: revoke inherited table
  -- grants, then apply the request/observation column split. The gateway
  -- holds nothing on C6.
  IF to_regclass('exomem_cloud_exports') IS NOT NULL THEN
    REVOKE ALL ON exomem_cloud_exports FROM PUBLIC;
    FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
        EXECUTE format('REVOKE ALL ON exomem_cloud_exports FROM %I', cloud_role);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
      GRANT SELECT ON exomem_cloud_exports TO substrate_app;
      GRANT INSERT (export_id, cell_id, requested_state, link_requested_at) ON exomem_cloud_exports TO substrate_app;
      GRANT UPDATE (requested_state, link_requested_at) ON exomem_cloud_exports TO substrate_app;
      -- Migration 0082: the signed grant, written once when the export is created. exomem_cellctl
      -- reads it with its table SELECT and holds no write on it.
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_exports'
          AND column_name = 'operation_grant'
      ) THEN
        GRANT INSERT (operation_grant) ON exomem_cloud_exports TO substrate_app;
      END IF;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_exports'
          AND column_name = 'recipient'
      ) THEN
        GRANT INSERT (recipient) ON exomem_cloud_exports TO substrate_app;
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_cellctl') THEN
      GRANT SELECT ON exomem_cloud_exports TO exomem_cellctl;
      GRANT UPDATE (observed_state, error_code, archive_bytes, archive_sha256, archive_version_id, upload_id,
        ready_at, expires_at, download_url, download_url_expires_at, link_issued_at)
        ON exomem_cloud_exports TO exomem_cellctl;
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = 'exomem_cloud_exports'
          AND column_name = 'packing_report'
      ) THEN
        GRANT UPDATE (packing_report) ON exomem_cloud_exports TO exomem_cellctl;
      END IF;
    END IF;

    -- Migration 0115: only the executor writes an export attempt, so no controller grant exists on it. Home
    -- reads it as substrate_app. The executor reads the export columns below and never writes the export row:
    -- the attempt guard locks that row itself.
    IF to_regclass(format('%I.exomem_cloud_export_attempts', target_schema)) IS NOT NULL THEN
      REVOKE ALL ON exomem_cloud_export_attempts FROM PUBLIC;
      FOREACH cloud_role IN ARRAY ARRAY['substrate_app', 'exomem_cellctl', 'exomem_gateway', 'exomem_executor'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = cloud_role) THEN
          EXECUTE format('REVOKE ALL ON exomem_cloud_export_attempts FROM %I', cloud_role);
        END IF;
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_app') THEN
        GRANT SELECT ON exomem_cloud_export_attempts TO substrate_app;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_executor') THEN
        REVOKE ALL ON exomem_cloud_exports FROM exomem_executor;
        GRANT SELECT (export_id, cell_id, recipient, requested_state, observed_state, operation_grant)
          ON exomem_cloud_exports TO exomem_executor;
        GRANT SELECT, INSERT ON exomem_cloud_export_attempts TO exomem_executor;
        -- Every phase and outcome column; the identity columns (export, cell, binding, window) stay as inserted.
        GRANT UPDATE (pause_pod_uid, captured_at, staging_namespace_uid, staging_claim_uid, staging_volume_uid,
          staging_provider, staging_csi_volume_handle, staging_physical_uuid, upload_pod_uid, upload_id,
          pack_pod_uid, sealed_bytes, sealed_sha256, sealed_parts, version_id, completed_at,
          verified_at, link_url, link_expires_at, ended_at, remote_removed_at)
          ON exomem_cloud_export_attempts TO exomem_executor;
      END IF;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_gateway')
     AND to_regclass('exomem_rate_limit_buckets') IS NOT NULL THEN
    -- "Insert and update the rate-limit buckets" (D7) reuses the existing
    -- shared upsert (db.ts's takeRateLimit), whose ON CONFLICT DO UPDATE
    -- SET/WHERE clauses read the row's own prior window_started_at and
    -- admitted_count to decide whether to reset or increment the window.
    -- PostgreSQL requires SELECT on any column an ON CONFLICT DO UPDATE
    -- expression reads from the target table, so that grant is included
    -- here even though the C1 privilege table's SELECT column does not
    -- name it -- exomem_rate_limit_buckets is not part of C1-C1d, and
    -- withholding SELECT here would make the mandated write inoperable
    -- rather than more private: the table holds only rate-limit bucket
    -- metadata, not tenant or cell data. Guarded on its own existence,
    -- separately from exomem_cloud_cells above, because it is a
    -- pre-existing hosted table rather than part of migration 0056.
    GRANT SELECT, INSERT, UPDATE ON exomem_rate_limit_buckets TO exomem_gateway;
  END IF;

  -- The gateway records when each app last reached its Exomem
  -- (recordCloudAppUse, cloud-oauth.ts). Its upsert reads the row's own
  -- last_used_at in ON CONFLICT DO UPDATE ... WHERE, which needs SELECT. The
  -- table holds only a grant id and a time, apart from the OAuth tables the
  -- gateway may only read.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_gateway')
     AND to_regclass('exomem_oauth_grant_usage') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE ON exomem_oauth_grant_usage TO exomem_gateway;
  END IF;

  -- The gateway reads the operator's open service notices to set the notice
  -- header (loadOpenServiceNotices, service-notice-header.ts). Read only: the two
  -- tables hold the operator's own words, times and cell ids, never tenant data.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_gateway')
     AND to_regclass('exomem_service_notices') IS NOT NULL
     AND to_regclass('exomem_service_notice_cells') IS NOT NULL THEN
    GRANT SELECT ON exomem_service_notices, exomem_service_notice_cells TO exomem_gateway;
  END IF;

  -- 3. Security review finding 3: exomem_gateway also runs
  -- findCloudOAuthAccessToken (cloud-oauth.ts) itself, connecting to
  -- Postgres directly (per the Exomem design, never through PgBouncer).
  -- Column-scoped SELECT on exactly what that query reads -- no C1-C1d
  -- columns beyond what it already has above, and never a write on any of
  -- these tables.
  --
  -- Each grant below is guarded on its own table's existence rather than
  -- one guard for the whole block, and the exomem_oauth_clients grant is
  -- additionally guarded on its CIMD-admission columns' existence (migration
  -- 0034, three migrations after the table itself in 0025). The five tables
  -- here were not all created together -- exomem_oauth_account_blocks is
  -- 0031, exomem_oauth_admitted_cimd_hosts is 0048 -- and grants run after
  -- every migration invocation, including one that stops partway through a
  -- historical upgrade path (migration-upgrade.integration.test.ts), so a
  -- statement naming a table or column that does not exist yet at that point
  -- would otherwise fail the whole script.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'exomem_gateway') THEN
    IF to_regclass('exomem_oauth_access_tokens') IS NOT NULL THEN
      GRANT SELECT (access_digest, revoked_at, expires_at, resource, family_id, grant_id, client_id, scopes)
        ON exomem_oauth_access_tokens TO exomem_gateway;
    END IF;
    IF to_regclass('exomem_oauth_token_families') IS NOT NULL THEN
      GRANT SELECT (id, grant_id, client_id, revoked_at, expires_at)
        ON exomem_oauth_token_families TO exomem_gateway;
    END IF;
    IF to_regclass('exomem_oauth_grants') IS NOT NULL THEN
      GRANT SELECT (id, user_id, tenant_id, client_id, resource, revoked_at)
        ON exomem_oauth_grants TO exomem_gateway;
    END IF;
    -- Migration 0088's per-grant context override: the gateway's COALESCE read.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_oauth_grants'
        AND column_name = 'client_context_override'
    ) THEN
      GRANT SELECT (client_context_override) ON exomem_oauth_grants TO exomem_gateway;
    END IF;
    -- Migration 0036 adds candidate/reviewer lineage to these tables. Keep
    -- partial historical upgrades safe while granting the lookup's exact reads.
    FOREACH oauth_table IN ARRAY ARRAY[
      'exomem_oauth_access_tokens', 'exomem_oauth_token_families', 'exomem_oauth_grants'
    ] LOOP
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = target_schema AND table_name = oauth_table AND column_name = 'candidate_id'
      ) THEN
        EXECUTE format('GRANT SELECT (candidate_id, reviewer_credential_id) ON %I.%I TO exomem_gateway',
          target_schema, oauth_table);
      END IF;
    END LOOP;
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_oauth_clients'
        AND column_name = 'client_platform'
    ) THEN
      GRANT SELECT (
        id, client_id, enabled, redirect_uris_digest, redirect_uris, admission_mode,
        metadata_document_digest, metadata_fetched_at, metadata_ttl_seconds, metadata_expires_at,
        cimd_host, client_platform
      ) ON exomem_oauth_clients TO exomem_gateway;
    END IF;
    -- Migration 0062's stored client name: the gateway names the token's
    -- client to the cell with it. Guarded on the column's own existence.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_oauth_clients'
        AND column_name = 'client_name'
    ) THEN
      GRANT SELECT (client_name) ON exomem_oauth_clients TO exomem_gateway;
    END IF;
    -- Migration 0088's stored client context: the gateway sets
    -- x-exomem-client-context from it. Guarded on the column's own existence,
    -- and the admission function's grant on its own signature.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_oauth_clients'
        AND column_name = 'client_context'
    ) THEN
      GRANT SELECT (client_context) ON exomem_oauth_clients TO exomem_gateway;
    END IF;
    IF to_regprocedure('exomem_oauth_client_admitted(text,boolean,bytea,timestamptz,integer,timestamptz,text,text,boolean,timestamptz)') IS NOT NULL THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION exomem_oauth_client_admitted(text,boolean,bytea,timestamptz,integer,timestamptz,text,text,boolean,timestamptz) TO exomem_gateway';
    END IF;
    IF to_regclass('exomem_oauth_admitted_cimd_hosts') IS NOT NULL THEN
      GRANT SELECT (host, platform) ON exomem_oauth_admitted_cimd_hosts TO exomem_gateway;
    END IF;
    -- Migration 0062: the generic client arm that findCloudOAuthAccessToken
    -- calls (exomem_oauth_generic_client_admitted, SECURITY INVOKER) reads
    -- the lane's enabled flag.
    IF to_regclass('exomem_oauth_generic_client_lane') IS NOT NULL THEN
      GRANT SELECT (enabled) ON exomem_oauth_generic_client_lane TO exomem_gateway;
    END IF;
    IF to_regclass('exomem_oauth_account_blocks') IS NOT NULL THEN
      GRANT SELECT (tenant_id, owner_user_id) ON exomem_oauth_account_blocks TO exomem_gateway;
    END IF;
    -- C310 round 2, L3: findCloudOAuthAccessToken also requires the tenant's
    -- own status to be outside deletion_pending/deleted, so it now joins
    -- exomem_tenants -- not a C1-C1d table, and outside the OAuth grant
    -- above only because it predates this fix.
    IF to_regclass('exomem_tenants') IS NOT NULL THEN
      GRANT SELECT (id, status) ON exomem_tenants TO exomem_gateway;
    END IF;
    -- Migration 0058's predicates are SECURITY INVOKER. The gateway needs
    -- only their eligibility reads, never credential secrets or billing writes.
    IF to_regprocedure('exomem_cloud_reviewer_authorized(uuid,uuid,uuid,text)') IS NOT NULL THEN
      GRANT SELECT (owner_user_id, marketplace_reviewer_purpose, desired_state, deleted_at)
        ON exomem_tenants TO exomem_gateway;
      IF to_regclass('exomem_users') IS NOT NULL THEN
        REVOKE SELECT (id, deleted_at) ON users FROM exomem_gateway;
        GRANT SELECT (id, deleted_at) ON exomem_users TO exomem_gateway;
      ELSE
        -- Partial upgrades still run migration 0058's shared-user predicate.
        GRANT SELECT (id, deleted_at) ON users TO exomem_gateway;
      END IF;
      GRANT SELECT (tenant_id, source, source_state, effective_state,
        provider_customer_ref, provider_subscription_ref, provider_transaction_ref)
        ON exomem_entitlements TO exomem_gateway;
      GRANT SELECT (id, tenant_id, owner_user_id, credential_kind, revoked_at, expires_at, provider)
        ON exomem_marketplace_reviewer_credentials TO exomem_gateway;
    END IF;
    -- Migration 0088: the gateway resolves an `exs_` service credential
    -- itself (findCloudServiceCredential), under the same least-privilege
    -- pattern as the OAuth lookup. The table stores only the secret's
    -- digest, so the gateway still never sees a secret. owner_user_id on
    -- exomem_tenants is the account-block predicate's join column.
    IF to_regclass('exomem_cloud_service_credentials') IS NOT NULL THEN
      GRANT SELECT (id, tenant_id, principal, secret_digest, revoked_at)
        ON exomem_cloud_service_credentials TO exomem_gateway;
      IF to_regclass('exomem_tenants') IS NOT NULL THEN
        GRANT SELECT (owner_user_id) ON exomem_tenants TO exomem_gateway;
      END IF;
    END IF;
    -- Review B1: migration 0088's shared tenant-access predicate runs
    -- SECURITY INVOKER, so it reads only the tenant and account-block
    -- columns the gateway was granted above. EXECUTE is granted anyway so
    -- the privilege table names the function's caller rather than relying
    -- on the PUBLIC default. substrate_app's issue path also relies on that
    -- PUBLIC default, because its schema-wide grant covers tables and
    -- sequences only; revoking EXECUTE from PUBLIC needs a grant here first.
    IF to_regprocedure('exomem_cloud_tenant_access_allowed(uuid,uuid)') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION exomem_cloud_tenant_access_allowed(uuid,uuid)
        TO exomem_gateway;
    END IF;
    -- Migration 0112's column, which migration 0114's shared tenant
    -- predicate reads: a tenant pending enrolment after a recovery is
    -- refused every token and service credential.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target_schema AND table_name = 'exomem_tenants'
        AND column_name = 'factors_pending_since'
    ) THEN
      GRANT SELECT (factors_pending_since) ON exomem_tenants TO exomem_gateway;
    END IF;
    -- Migration 0116: the bearer-token lookup probes the waiting-reset
    -- partial index for the account notice (`scheduled` before due_at,
    -- `active` until closes_at). The gateway reads only those five columns.
    IF to_regclass('exomem_sign_in_resets') IS NOT NULL THEN
      GRANT SELECT (tenant_id, state, requested_at, due_at, closes_at)
        ON exomem_sign_in_resets TO exomem_gateway;
    END IF;
    -- Migration 0121: the same lookup probes the tenant's live lock wait and its newest
    -- tenant-lock notice for the tenant lock's account notice. Only these columns; a notice's
    -- dedupe key, retry time and Home dismissal stay unreadable.
    -- The notices' operation column also comes from 0121, so both grants wait for its table.
    IF to_regclass('exomem_tenant_lock_waits') IS NOT NULL THEN
      GRANT SELECT (tenant_id, operation, state, requested_at, due_at, closes_at)
        ON exomem_tenant_lock_waits TO exomem_gateway;
      GRANT SELECT (tenant_id, change, operation, occurred_at)
        ON exomem_tenant_lock_home_notices TO exomem_gateway;
    END IF;
    -- Migration 0127: for `records.refresh_source` the gateway reads the identifier of the
    -- tenant's live connection. It gets no account names here, but the public lookup answers an
    -- identifier with the name, so whoever holds this role can learn them.
    IF to_regclass('exomem_source_connections') IS NOT NULL THEN
      GRANT SELECT (tenant_id, provider, identifier, expires_at, ended_at)
        ON exomem_source_connections TO exomem_gateway;
    END IF;
    -- Migration 0127 too: before it signs a playlist for Soundiiz, the gateway reads whether the
    -- person turned that on. Only Home turns it on or off.
    IF to_regclass('exomem_destination_switches') IS NOT NULL THEN
      GRANT SELECT (tenant_id, provider) ON exomem_destination_switches TO exomem_gateway;
    END IF;
  END IF;
END
$$;

-- The observer (lock-cloud-identity-rows-and-record-issuance, D14): a login for daily checks that
-- reads states, images, error codes and times. Every run first takes back whatever the role holds
-- in this schema and then grants this list, so a hand-typed grant lasts until the next run. The list
-- names columns, never a whole table, so a column that a later migration adds stays closed until a
-- reviewed change names it. It leaves out each tenant, person, e-mail address, network address, link,
-- payload, wrapped key, grant and digest. A database without the role, or without one of the tables
-- or columns, passes.
DO $$
DECLARE
  target_schema text := current_schema();
  observed_table text;
  observed_columns text[];
  column_list text;
  held_function regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'substrate_observer') THEN
    RETURN;
  END IF;

  -- A revoke on a table also takes back the rights on its columns.
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM substrate_observer', target_schema);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM substrate_observer', target_schema);
  FOR held_function IN
    SELECT DISTINCT routine.oid::regprocedure
    FROM pg_proc AS routine, aclexplode(routine.proacl) AS held
    WHERE routine.pronamespace = target_schema::regnamespace
      AND held.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'substrate_observer')
  LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM substrate_observer', held_function);
  END LOOP;

  FOR observed_table, observed_columns IN
    SELECT * FROM (VALUES
      ('exomem_cloud_cells', ARRAY['cell_id', 'storage_gib', 'grown_storage_gib', 'rollout_priority',
        'desired_state', 'desired_image', 'generation', 'observed_generation', 'observed_state',
        'observed_image', 'ready', 'last_error_code', 'observed_at', 'last_backup_at', 'hold_kind',
        'hold_started_at', 'custody_observation', 'used_bytes', 'filesystem_bytes', 'usage_observed_at',
        'deletion_stopped_at', 'created_at', 'updated_at']),
      ('exomem_cloud_settings', ARRAY['key', 'value']),
      ('exomem_cloud_rollout', ARRAY['id', 'paused', 'error_code', 'held_cell_id', 'last_good_image', 'updated_at']),
      ('exomem_cloud_capacity', ARRAY['node', 'cell_slots', 'attachments_used', 'observed_at']),
      ('exomem_cloud_image_history', ARRAY['image', 'release_tag', 'recorded_at']),
      ('exomem_cloud_image_changes', ARRAY['id', 'changed_at', 'subject', 'cell_id', 'old_image', 'new_image',
        'database_role']),
      ('schema_migrations', ARRAY['version', 'applied_at']),
      ('schema_releases', ARRAY['commit_sha', 'status', 'recorded_at']),
      ('exomem_health_proofs', ARRAY['component', 'started_at', 'checked_at', 'success']),
      ('exomem_hosted_alert_transitions', ARRAY['job', 'alert', 'active', 'received_at', 'notification_state',
        'notification_attempts', 'claimed_until', 'notified_at', 'last_error_code', 'suppressed']),
      ('exomem_email_outbox', ARRAY['kind', 'state', 'attempts', 'not_before', 'expires_at', 'lease_expires_at',
        'last_error_code', 'sent_at', 'created_at', 'updated_at', 'due_at', 'send_tier']),
      ('exomem_access_delivery_outbox', ARRAY['state', 'attempts', 'next_attempt_at', 'expires_at',
        'last_error_code', 'sent_at', 'created_at', 'updated_at']),
      ('exomem_cloud_exports', ARRAY['cell_id', 'requested_state', 'observed_state', 'error_code', 'ready_at',
        'expires_at', 'created_at', 'updated_at']),
      ('exomem_cloud_imports', ARRAY['cell_id', 'kind', 'requested_state', 'observed_state', 'error_code',
        'created_at', 'updated_at'])
    ) AS observed(table_name, column_names)
  LOOP
    SELECT string_agg(quote_ident(attribute.attname), ', ' ORDER BY attribute.attnum) INTO column_list
    FROM pg_attribute AS attribute
    WHERE attribute.attrelid = to_regclass(format('%I.%I', target_schema, observed_table))
      AND attribute.attnum > 0 AND NOT attribute.attisdropped
      AND attribute.attname = ANY (observed_columns);
    IF column_list IS NOT NULL THEN
      EXECUTE format('GRANT SELECT (%s) ON %I TO substrate_observer', column_list, observed_table);
    END IF;
  END LOOP;
END
$$;

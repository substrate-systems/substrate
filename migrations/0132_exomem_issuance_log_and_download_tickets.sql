-- The issuance log and the download ticket rows (lock-cloud-identity-rows-and-record-issuance,
-- D5, D6, D8). Every credential insert writes one log record in its own
-- transaction, and a record that cannot be written fails the insert.

-- A write to a table below waits behind this transaction until it commits,
-- which is after the records for the existing rows are written. The timeout
-- bounds each wait, not the migration: when a lock stays busy, the migration
-- fails, the job fails, and the operator starts the job again. One statement
-- takes the locks in the order that the flows already write these tables: a
-- cell, then sessions, then token families, then tokens. SHARE ROW EXCLUSIVE is the mode that
-- CREATE TRIGGER takes. The download ticket table is created below, so no other
-- session can see it before the commit and it needs no lock.
SET LOCAL lock_timeout = '5s';

LOCK TABLE
  exomem_cloud_cells,
  exomem_sessions,
  exomem_oauth_token_families,
  exomem_oauth_refresh_tokens,
  exomem_oauth_access_tokens,
  exomem_cloud_service_credentials
  IN SHARE ROW EXCLUSIVE MODE;

-- One record for each credential insert. Identifiers only: no token, digest,
-- secret, principal, path or address. No foreign keys, so a record outlives its
-- credential row and the insert stays cheap.
CREATE TABLE exomem_cloud_issuance_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The database clock when the record was written. A backfilled record holds
  -- the migration's time, not the issuance time.
  recorded_at timestamptz NOT NULL DEFAULT now(),
  -- One kind for each table that has a recording trigger: a closed set that this
  -- schema fixes, not data.
  credential_kind text NOT NULL CHECK (credential_kind IN (
    'access_token', 'refresh_token', 'token_family', 'service_credential', 'download_ticket',
    'browser_session'
  )),
  credential_id uuid NOT NULL,
  grant_id uuid,
  family_id uuid,
  client_id uuid,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  -- When the credential stops being usable, so the prune keeps the record until
  -- 90 days after. A browser session, a token family, an access token, a refresh token
  -- and a download ticket take their expiry. A token family that is revoked or deleted before it
  -- expires moves to the database clock's time. A service credential has no
  -- expiry: its record takes the time the credential ends, by the database clock,
  -- when it is revoked or its row is deleted. Empty while that credential is
  -- live, and the prune never deletes an empty one.
  expires_at timestamptz,
  -- The role that connected (session_user), not the owner that the recording
  -- function runs as.
  database_role text NOT NULL,
  backfilled boolean NOT NULL DEFAULT false
);

-- The prune reads by expiry, and one tenant's records list newest first.
CREATE INDEX exomem_cloud_issuance_log_expires_idx ON exomem_cloud_issuance_log (expires_at);
CREATE INDEX exomem_cloud_issuance_log_tenant_idx ON exomem_cloud_issuance_log (tenant_id, id);
-- Credential checks and service credential or family end events use the same
-- lookup. The time index lets a later audit find recent commits below a saved ID.
CREATE INDEX exomem_cloud_issuance_log_credential_idx
  ON exomem_cloud_issuance_log (credential_kind, credential_id, recorded_at);
CREATE INDEX exomem_cloud_issuance_log_replay_idx
  ON exomem_cloud_issuance_log (recorded_at, id) WHERE NOT backfilled;

-- The log refuses every writer that is not the schema owner, whatever rights
-- the writer holds. The recording and prune functions run as the schema owner.
-- The guard reads only the role, and no foreign key acts on the log, so it runs
-- once for each statement: a prune of many records calls it once, not per record.
CREATE TRIGGER exomem_cloud_issuance_log_owner_only
  AFTER INSERT OR UPDATE OR DELETE ON exomem_cloud_issuance_log
  FOR EACH STATEMENT EXECUTE FUNCTION exomem_refuse_unless_schema_owner();
CREATE TRIGGER exomem_cloud_issuance_log_owner_only_truncate
  BEFORE TRUNCATE ON exomem_cloud_issuance_log
  FOR EACH STATEMENT EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- A download ticket is a signed message, and no row backed it. The web app now
-- stores one row for each ticket, and the gateway requires it. Cleanup deletes
-- expired rows. The gateway joins the token family when it uses the ticket.
-- The recording function reads the grant, tenant and user through the family.
-- Those lookups need only the family ID, so the row needs no foreign key or grant.
CREATE TABLE exomem_cloud_download_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL,
  -- The ticket's claim: a SHA-256 of the path, in lower-case hexadecimal.
  path_sha256 text NOT NULL CHECK (path_sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Two tickets with these three values carry the same authority and share one row.
  UNIQUE (family_id, path_sha256, expires_at)
);
CREATE INDEX exomem_cloud_download_tickets_expiry_idx ON exomem_cloud_download_tickets (expires_at);

-- A ticket row never changes, so every update is refused unless the schema owner runs it.
CREATE TRIGGER exomem_cloud_download_tickets_update_lock
  AFTER UPDATE ON exomem_cloud_download_tickets
  FOR EACH ROW EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- Default privileges would give the web app's role every right on the two new
-- tables. Take back each right that any other role holds on them, in the
-- transaction that creates them. The grants script then gives back what each
-- role needs.
DO $migration$
DECLARE
  new_table text;
  holder record;
BEGIN
  FOREACH new_table IN ARRAY ARRAY['exomem_cloud_issuance_log', 'exomem_cloud_download_tickets'] LOOP
    FOR holder IN
      SELECT DISTINCT acl.grantee
      FROM pg_class AS relation, aclexplode(relation.relacl) AS acl
      WHERE relation.oid = to_regclass(new_table) AND acl.grantee <> relation.relowner
    LOOP
      EXECUTE format(
        'REVOKE ALL ON %I FROM %s',
        new_table,
        CASE WHEN holder.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(holder.grantee)) END
      );
    END LOOP;
  END LOOP;
END;
$migration$;

-- The recording function and the prune function run as the schema owner,
-- because they write a table on which their callers hold nothing. Each pins
-- `search_path = pg_catalog, pg_temp` and names every object with its schema,
-- and the migration creates each through current_schema(), so a temporary
-- table cannot take the place of the grant table or the log.
DO $migration$
DECLARE
  target_schema text := current_schema();
BEGIN
  -- TG_ARGV[0] is the credential kind. The function reads only what the row does
  -- not name: a refresh token's or a download ticket's grant through its token
  -- family, a tenant and a user through the grant, a service credential's owner
  -- through its tenant. A browser session names its own tenant and user. Any missing row raises, so the credential insert fails closed.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_record_issuance() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $body$
    DECLARE
      kind text := TG_ARGV[0];
      the_grant uuid;
      the_family uuid;
      the_client uuid;
      the_tenant uuid;
      the_user uuid;
      the_expiry timestamptz;
    BEGIN
      -- The end of a credential: the revocation or the delete of its row. The record
      -- takes the database clock's statement time, not the row's revoked_at, which the
      -- web app's role writes and could set in the past to bring the prune forward.
      -- The statement time, not now(), so that retention runs from the revoking or
      -- deleting statement and not from the start of a long transaction. A revocation
      -- is one-way, so it cannot end a live credential's record early. A record keeps
      -- an end that is already in the past.
      IF TG_OP <> 'INSERT' THEN
        IF kind = 'service_credential' THEN
          UPDATE %1$I.exomem_cloud_issuance_log AS record
          SET expires_at = pg_catalog.statement_timestamp()
          WHERE record.credential_kind = 'service_credential'
            AND record.credential_id = OLD.id AND record.expires_at IS NULL;
        ELSIF kind = 'token_family' THEN
          UPDATE %1$I.exomem_cloud_issuance_log AS record
          SET expires_at = pg_catalog.statement_timestamp()
          WHERE record.credential_kind = 'token_family'
            AND record.credential_id = OLD.id AND record.expires_at > pg_catalog.statement_timestamp();
        END IF;
        RETURN NULL;
      END IF;

      -- A row inserted already revoked ends at its insert, by the same rule as a
      -- revocation: the schema accepts such a row, and the web app's role can insert it.
      -- Without this, a service credential's record would stay open and the prune
      -- would never select it, and a family's would keep its future expiry. An access
      -- token and a browser session also have a revocation column, but their records
      -- always take their expiry, on a revocation as well, so they need no case here.
      IF kind = 'browser_session' THEN
        the_tenant := NEW.tenant_id; the_user := NEW.user_id; the_expiry := NEW.expires_at;
      ELSIF kind = 'token_family' THEN
        the_grant := NEW.grant_id; the_family := NEW.id;
        the_client := NEW.client_id; the_expiry := NEW.expires_at;
        IF NEW.revoked_at IS NOT NULL THEN
          the_expiry := least(NEW.expires_at, pg_catalog.statement_timestamp());
        END IF;
      ELSIF kind = 'access_token' THEN
        the_grant := NEW.grant_id; the_family := NEW.family_id;
        the_client := NEW.client_id; the_expiry := NEW.expires_at;
      ELSIF kind IN ('refresh_token', 'download_ticket') THEN
        SELECT family.grant_id, family.client_id INTO the_grant, the_client
        FROM %1$I.exomem_oauth_token_families AS family WHERE family.id = NEW.family_id;
        the_family := NEW.family_id; the_expiry := NEW.expires_at;
        IF kind = 'download_ticket' THEN
          -- The expiry index bounds each mint to 32 candidates before locking,
          -- so a locked backlog cannot make a request walk the expired table.
          WITH candidates AS MATERIALIZED (
            SELECT candidate.id, candidate.expires_at
            FROM %1$I.exomem_cloud_download_tickets AS candidate
            WHERE candidate.expires_at <= pg_catalog.statement_timestamp()
              AND candidate.id <> NEW.id
            ORDER BY candidate.expires_at
            LIMIT 32
          )
          DELETE FROM %1$I.exomem_cloud_download_tickets AS expired
          WHERE expired.id = (
            SELECT lock_target.id
            FROM candidates
            JOIN %1$I.exomem_cloud_download_tickets AS lock_target ON lock_target.id = candidates.id
            ORDER BY candidates.expires_at
            LIMIT 1
            FOR UPDATE OF lock_target SKIP LOCKED
          );
        END IF;
      ELSIF kind = 'service_credential' THEN
        the_tenant := NEW.tenant_id;
        IF NEW.revoked_at IS NOT NULL THEN
          the_expiry := pg_catalog.statement_timestamp();
        END IF;
      END IF;

      IF kind = 'service_credential' THEN
        SELECT tenant.owner_user_id INTO the_user
        FROM %1$I.exomem_tenants AS tenant WHERE tenant.id = the_tenant;
      ELSIF kind <> 'browser_session' THEN
        SELECT grant_row.tenant_id, grant_row.user_id, coalesce(the_client, grant_row.client_id)
          INTO the_tenant, the_user, the_client
        FROM %1$I.exomem_oauth_grants AS grant_row WHERE grant_row.id = the_grant;
      END IF;
      IF the_user IS NULL THEN
        RAISE EXCEPTION 'EXOMEM_ISSUANCE_UNRECORDED: no account for this credential'
          USING ERRCODE = '23503';
      END IF;

      INSERT INTO %1$I.exomem_cloud_issuance_log (
        credential_kind, credential_id, grant_id, family_id, client_id,
        tenant_id, user_id, expires_at, database_role
      ) VALUES (
        kind, NEW.id, the_grant, the_family, the_client,
        the_tenant, the_user, the_expiry, session_user
      );
      RETURN NULL;
    END;
    $body$;
  $definition$, target_schema);

  -- A record is kept until 90 days after its credential expires, or ends: a token
  -- family that is revoked or deleted, and a service credential. The 90 days is a
  -- constant here, not a setting: changing it takes a migration. A record of a live
  -- service credential never matches. One call deletes at most 10000 records, so
  -- the reconcile job's call stays short. The expiry index picks the records, and
  -- the delete reaches each one through the primary key. A join of the picked
  -- records to the log could read the whole log once the backlog fills a call.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_prune_issuance_log() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $body$
    DECLARE
      deleted integer;
    BEGIN
      DELETE FROM %1$I.exomem_cloud_issuance_log AS record
      WHERE record.id = ANY (ARRAY(
        SELECT stale.id FROM %1$I.exomem_cloud_issuance_log AS stale
        WHERE stale.expires_at < pg_catalog.now() - interval '2160 hours'
        ORDER BY stale.expires_at
        LIMIT 10000
      ));
      GET DIAGNOSTICS deleted = ROW_COUNT;
      RETURN deleted;
    END;
    $body$;
  $definition$, target_schema);

  -- A tenant's service credentials end when its last cell that is not deleted
  -- ends. A credential belongs to the tenant, not to one cell, so a live one would
  -- serve the tenant's next cell after re-admission, and its record would stay open
  -- and never be pruned. A re-key holds two cells that are not deleted for one
  -- tenant, and its cutover deletes the old cell while the new one serves. The
  -- function therefore revokes nothing while the tenant still has a cell that is
  -- not deleted. It locks those cells with FOR SHARE: when two transactions delete
  -- a tenant's two cells at once, each waits for the other's row. PostgreSQL then
  -- fails one of them with a deadlock, and the other sees the committed state. No
  -- credential stays live without a cell that is not deleted. This function runs
  -- as the role that changes the cell, not as the schema owner. Only the web app's
  -- role changes a cell's desired state, and it holds update on the revocation
  -- column and on the columns that the share lock needs, so the function needs no
  -- owner rights. It sets the revocation time from the statement's clock and leaves
  -- the revoking principal empty, because no operator revoked the credential. The
  -- existing trigger on the credential table then ends its record. It pins its path
  -- for the same reason as the functions above.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_revoke_service_credentials_of_cell() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
    AS $body$
    BEGIN
      -- The revocation must see credentials that committed while deletion
      -- waited for the cell lock. The web transaction already uses read
      -- committed. Refuse a stale snapshot before deleting or revoking.
      IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Cell deletion must use READ COMMITTED to revoke service credentials'
          USING ERRCODE = '0A000';
      END IF;
      -- The same condition as the migration's one-time revoke below: the tenant has
      -- no cell other than deleted ones once this statement's change is in place.
      PERFORM 1 FROM %1$I.exomem_cloud_cells AS cell
      WHERE cell.tenant_id = OLD.tenant_id AND cell.desired_state <> 'deleted'
      FOR SHARE;
      IF FOUND THEN
        RETURN NULL;
      END IF;
      UPDATE %1$I.exomem_cloud_service_credentials AS credential
      SET revoked_at = pg_catalog.statement_timestamp()
      WHERE credential.tenant_id = OLD.tenant_id AND credential.revoked_at IS NULL;
      RETURN NULL;
    END;
    $body$;
  $definition$, target_schema);

  -- A service credential needs a live cell when it is inserted, and the check
  -- locks that cell's row. Without the lock, a credential could commit just after
  -- the trigger above ran for a deletion that the credential's transaction had not
  -- seen, and it would stay live for the tenant's next cell. The share lock makes
  -- a deletion wait for the insert, and the trigger above then revokes the
  -- committed credential. An insert that waits for a deletion finds no live cell
  -- when the deletion commits, and is refused. It runs with its caller's rights,
  -- which are the web app's role's: select on the cell's columns and update on the
  -- columns that the share lock needs. It pins its path like the functions above.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_require_live_cell_for_service_credential() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
    AS $body$
    BEGIN
      PERFORM 1 FROM %1$I.exomem_cloud_cells AS cell
      WHERE cell.tenant_id = NEW.tenant_id AND cell.desired_state <> 'deleted'
      FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'EXOMEM_SERVICE_CREDENTIAL_NO_LIVE_CELL: the tenant has no cell that is not deleted'
          USING ERRCODE = '23503', CONSTRAINT = 'exomem_cloud_service_credentials_live_cell';
      END IF;
      RETURN NEW;
    END;
    $body$;
  $definition$, target_schema);

  -- PostgreSQL gives PUBLIC execute on every new function. With it, any role
  -- could attach the recording function to a trigger on its own table and
  -- append records for rows that never existed. The grants script gives the web
  -- app's role execute on the prune function only. The cell trigger's function is
  -- closed the same way, though it runs with its caller's rights and can write
  -- nothing that its caller cannot.
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_record_issuance() FROM PUBLIC', target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_prune_issuance_log() FROM PUBLIC', target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_revoke_service_credentials_of_cell() FROM PUBLIC', target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_require_live_cell_for_service_credential() FROM PUBLIC', target_schema);
END;
$migration$;

-- One AFTER INSERT row trigger on each credential table. PostgreSQL checks the
-- execute right when a trigger is created, not when it fires, so no role but
-- the schema owner can attach the function.
CREATE TRIGGER exomem_oauth_token_families_issuance_record
  AFTER INSERT ON exomem_oauth_token_families
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('token_family');
CREATE TRIGGER exomem_oauth_access_tokens_issuance_record
  AFTER INSERT ON exomem_oauth_access_tokens
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('access_token');
CREATE TRIGGER exomem_oauth_refresh_tokens_issuance_record
  AFTER INSERT ON exomem_oauth_refresh_tokens
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('refresh_token');
CREATE TRIGGER exomem_cloud_service_credentials_issuance_record
  AFTER INSERT ON exomem_cloud_service_credentials
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('service_credential');
-- The same function ends the record when the credential ends. A WHEN clause
-- cannot read NEW in a delete trigger, so a revocation and a delete get one trigger each.
-- A delete that the account's deletion cascades to fires the delete trigger too.
CREATE TRIGGER exomem_oauth_token_families_issuance_end_revoke
  AFTER UPDATE ON exomem_oauth_token_families
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION exomem_record_issuance('token_family');
CREATE TRIGGER exomem_oauth_token_families_issuance_end_delete
  AFTER DELETE ON exomem_oauth_token_families
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('token_family');
CREATE TRIGGER exomem_cloud_service_credentials_issuance_end_revoke
  AFTER UPDATE ON exomem_cloud_service_credentials
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION exomem_record_issuance('service_credential');
CREATE TRIGGER exomem_cloud_service_credentials_issuance_end_delete
  AFTER DELETE ON exomem_cloud_service_credentials
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('service_credential');
CREATE TRIGGER exomem_cloud_download_tickets_issuance_record
  AFTER INSERT ON exomem_cloud_download_tickets
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('download_ticket');
-- A browser session expires within days, so a revocation leaves its record as it is.
CREATE TRIGGER exomem_sessions_issuance_record
  AFTER INSERT ON exomem_sessions
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('browser_session');

-- A cell that becomes deleted, by update or by a delete of a live row, revokes the
-- tenant's service credentials in the same statement, whichever release runs it,
-- when the tenant has no other cell that is not deleted. The delete trigger covers
-- the schema owner, the only role that can delete a cell row. Deleting a row that
-- is already deleted changes nothing for the tenant.
CREATE TRIGGER exomem_cloud_cells_service_credentials_end_update
  AFTER UPDATE ON exomem_cloud_cells
  FOR EACH ROW WHEN (OLD.desired_state IS DISTINCT FROM 'deleted' AND NEW.desired_state = 'deleted')
  EXECUTE FUNCTION exomem_revoke_service_credentials_of_cell();
CREATE TRIGGER exomem_cloud_cells_service_credentials_end_delete
  AFTER DELETE ON exomem_cloud_cells
  FOR EACH ROW WHEN (OLD.desired_state IS DISTINCT FROM 'deleted')
  EXECUTE FUNCTION exomem_revoke_service_credentials_of_cell();

-- A service credential is inserted only for a tenant with a live cell, and the
-- insert locks that cell's row (the function's comment says why).
CREATE TRIGGER exomem_cloud_service_credentials_live_cell
  BEFORE INSERT ON exomem_cloud_service_credentials
  FOR EACH ROW EXECUTE FUNCTION exomem_require_live_cell_for_service_credential();

-- One-time revoke. A service credential of a tenant with no cell other than deleted
-- ones is not served, so it ends now, whichever release deleted the cell. The
-- revocation time is the migration's time, and the revoking principal stays empty.
-- It runs before the backfill, which then writes each ended credential's record
-- with that time.
UPDATE exomem_cloud_service_credentials AS credential
SET revoked_at = pg_catalog.now()
WHERE credential.revoked_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM exomem_cloud_cells AS cell
    WHERE cell.tenant_id = credential.tenant_id AND cell.desired_state <> 'deleted'
  );

-- One backfilled record for each credential row that exists, except a row whose
-- record the prune would delete at once: its end is more than 90 days old, which is
-- the prune function's constant. Each record takes the end that the recording
-- function would write. It runs after the triggers exist and inside the transaction
-- that holds the locks, so no row can land between the two steps without a record.
-- The ticket table is new and empty.
INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, grant_id, family_id, client_id,
  tenant_id, user_id, expires_at, database_role, backfilled
)
-- A family that is revoked already ends at the migration's time, unless it expired earlier.
SELECT 'token_family', family.id, family.grant_id, family.id, family.client_id,
       grant_row.tenant_id, grant_row.user_id, family_end.at, current_user, true
FROM exomem_oauth_token_families AS family
JOIN exomem_oauth_grants AS grant_row ON grant_row.id = family.grant_id
CROSS JOIN LATERAL (
  SELECT CASE WHEN family.revoked_at IS NOT NULL
              THEN least(family.expires_at, pg_catalog.now()) ELSE family.expires_at END AS at
) AS family_end
WHERE family_end.at >= pg_catalog.now() - interval '2160 hours';

INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, grant_id, family_id, client_id,
  tenant_id, user_id, expires_at, database_role, backfilled
)
SELECT 'access_token', token.id, token.grant_id, token.family_id, token.client_id,
       grant_row.tenant_id, grant_row.user_id, token.expires_at, current_user, true
FROM exomem_oauth_access_tokens AS token
JOIN exomem_oauth_grants AS grant_row ON grant_row.id = token.grant_id
WHERE token.expires_at >= pg_catalog.now() - interval '2160 hours';

INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, grant_id, family_id, client_id,
  tenant_id, user_id, expires_at, database_role, backfilled
)
SELECT 'refresh_token', token.id, family.grant_id, token.family_id, family.client_id,
       grant_row.tenant_id, grant_row.user_id, token.expires_at, current_user, true
FROM exomem_oauth_refresh_tokens AS token
JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
JOIN exomem_oauth_grants AS grant_row ON grant_row.id = family.grant_id
WHERE token.expires_at >= pg_catalog.now() - interval '2160 hours';

INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, tenant_id, user_id, expires_at, database_role, backfilled
)
SELECT 'browser_session', session.id, session.tenant_id, session.user_id, session.expires_at, current_user, true
FROM exomem_sessions AS session
WHERE session.expires_at >= pg_catalog.now() - interval '2160 hours';

-- A credential that is revoked already ends at the migration's time, like every
-- backfilled time, so the prune keeps its record 90 days from the migration.
INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, tenant_id, user_id, expires_at, database_role, backfilled
)
SELECT 'service_credential', credential.id, credential.tenant_id, tenant.owner_user_id,
       CASE WHEN credential.revoked_at IS NOT NULL THEN pg_catalog.now() END, current_user, true
FROM exomem_cloud_service_credentials AS credential
JOIN exomem_tenants AS tenant ON tenant.id = credential.tenant_id;

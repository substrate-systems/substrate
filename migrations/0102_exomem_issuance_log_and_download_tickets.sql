-- The issuance log and the download ticket rows (lock-cloud-identity-rows-and-record-issuance,
-- D5, D6, D8). Every credential insert writes one log record in its own
-- transaction, and a record that cannot be written fails the insert.

-- A write to a table below waits behind this transaction until it commits,
-- which is after the records for the existing rows are written. The timeout
-- bounds each wait, not the migration: when a lock stays busy, the migration
-- fails, the job fails, and the operator starts the job again. One statement
-- takes the locks in the order that revocation and issuance already write these
-- tables (token families, then tokens). SHARE ROW EXCLUSIVE is the mode that
-- CREATE TRIGGER takes. The download ticket table is created below, so no other
-- session can see it before the commit and it needs no lock.
SET LOCAL lock_timeout = '5s';

LOCK TABLE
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
    'access_token', 'refresh_token', 'token_family', 'service_credential', 'download_ticket'
  )),
  credential_id uuid NOT NULL,
  grant_id uuid,
  family_id uuid,
  client_id uuid,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  -- Empty for a credential that has no expiry, which the prune never deletes.
  expires_at timestamptz,
  -- The role that connected (session_user), not the owner that the recording
  -- function runs as.
  database_role text NOT NULL,
  backfilled boolean NOT NULL DEFAULT false
);

-- The prune reads by expiry, and one tenant's records list newest first.
CREATE INDEX exomem_cloud_issuance_log_expires_idx ON exomem_cloud_issuance_log (expires_at);
CREATE INDEX exomem_cloud_issuance_log_tenant_idx ON exomem_cloud_issuance_log (tenant_id, id);

-- The log refuses every writer that is not the schema owner, whatever rights
-- the writer holds. The recording and prune functions run as the schema owner.
CREATE TRIGGER exomem_cloud_issuance_log_owner_only
  AFTER INSERT OR UPDATE OR DELETE ON exomem_cloud_issuance_log
  FOR EACH ROW EXECUTE FUNCTION exomem_refuse_unless_schema_owner();
CREATE TRIGGER exomem_cloud_issuance_log_owner_only_truncate
  BEFORE TRUNCATE ON exomem_cloud_issuance_log
  FOR EACH STATEMENT EXECUTE FUNCTION exomem_refuse_unless_schema_owner();

-- A download ticket is a signed message, and no row backed it. The web app now
-- stores one row for each ticket, and the gateway requires it. A row lives at
-- most one day. No foreign key: the gateway joins the token family when it
-- uses the ticket. The grant column is not read by the gateway. The guard below
-- ties it to the token family's grant, and the recording function reads the
-- tenant and the user through the family, so the row's own claim decides nothing.
CREATE TABLE exomem_cloud_download_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL,
  grant_id uuid NOT NULL,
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
  -- through its tenant. A ticket row also names a grant, but the record takes
  -- the family's. Any missing row raises, so the credential insert fails closed.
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
      IF kind = 'token_family' THEN
        the_grant := NEW.grant_id; the_family := NEW.id;
        the_client := NEW.client_id; the_expiry := NEW.expires_at;
      ELSIF kind = 'access_token' THEN
        the_grant := NEW.grant_id; the_family := NEW.family_id;
        the_client := NEW.client_id; the_expiry := NEW.expires_at;
      ELSIF kind IN ('refresh_token', 'download_ticket') THEN
        SELECT family.grant_id, family.client_id INTO the_grant, the_client
        FROM %1$I.exomem_oauth_token_families AS family WHERE family.id = NEW.family_id;
        the_family := NEW.family_id; the_expiry := NEW.expires_at;
      ELSIF kind = 'service_credential' THEN
        the_tenant := NEW.tenant_id;
      END IF;

      IF kind = 'service_credential' THEN
        SELECT tenant.owner_user_id INTO the_user
        FROM %1$I.exomem_tenants AS tenant WHERE tenant.id = the_tenant;
      ELSE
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

  -- The ticket guard. A ticket row must name the grant that its token family
  -- belongs to. The gateway admits a ticket on the family, the path digest and
  -- the expiry, so without this a role that can insert a row names another
  -- tenant's family with a grant of its own, and the gateway admits it.
  -- It runs as the schema owner so that it reads the family whatever the
  -- inserting role may select. A family that does not exist refuses the row too.
  -- A web request inserts the grant that it read from the family, so a flow
  -- never meets the refusal, except when the family has gone since the ticket was signed.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_refuse_ticket_grant_mismatch() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $body$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM %1$I.exomem_oauth_token_families AS family
        WHERE family.id = NEW.family_id AND family.grant_id = NEW.grant_id
      ) THEN
        -- %%: the format() call around this body reads each single percent sign as a placeholder.
        RAISE EXCEPTION 'EXOMEM_ROW_LOCKED: insert on %% names a grant that its token family does not have',
          TG_TABLE_NAME USING ERRCODE = '42501';
      END IF;
      RETURN NULL;
    END;
    $body$;
  $definition$, target_schema);

  -- A record is kept until 90 days after its credential expires. The 90 days
  -- is a constant here, not a setting: changing it takes a migration. A record
  -- whose credential has no expiry never matches. One call deletes at most
  -- 10000 records, so the reconcile job's call stays short.
  EXECUTE format($definition$
    CREATE FUNCTION %1$I.exomem_prune_issuance_log() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $body$
    DECLARE
      deleted integer;
    BEGIN
      DELETE FROM %1$I.exomem_cloud_issuance_log AS record
      USING (
        SELECT stale.id FROM %1$I.exomem_cloud_issuance_log AS stale
        WHERE stale.expires_at < pg_catalog.now() - interval '90 days'
        ORDER BY stale.expires_at
        LIMIT 10000
      ) AS doomed
      WHERE record.id = doomed.id;
      GET DIAGNOSTICS deleted = ROW_COUNT;
      RETURN deleted;
    END;
    $body$;
  $definition$, target_schema);

  -- PostgreSQL gives PUBLIC execute on every new function. With it, any role
  -- could attach the recording function to a trigger on its own table and
  -- append records for rows that never existed. The grants script gives the web
  -- app's role execute on the prune function only.
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_record_issuance() FROM PUBLIC', target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_prune_issuance_log() FROM PUBLIC', target_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.exomem_refuse_ticket_grant_mismatch() FROM PUBLIC', target_schema);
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
CREATE TRIGGER exomem_cloud_download_tickets_issuance_record
  AFTER INSERT ON exomem_cloud_download_tickets
  FOR EACH ROW EXECUTE FUNCTION exomem_record_issuance('download_ticket');

-- The ticket guard is an AFTER row trigger like the others, so it judges the stored row.
-- Both triggers fire on every insert, in the order of their names; either one fails the insert.
CREATE TRIGGER exomem_cloud_download_tickets_grant_match
  AFTER INSERT ON exomem_cloud_download_tickets
  FOR EACH ROW EXECUTE FUNCTION exomem_refuse_ticket_grant_mismatch();

-- One backfilled record for each credential row that exists. It runs after the
-- triggers exist and inside the transaction that holds the locks, so no row can
-- land between the two steps without a record. The ticket table is new and empty.
INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, grant_id, family_id, client_id,
  tenant_id, user_id, expires_at, database_role, backfilled
)
SELECT 'token_family', family.id, family.grant_id, family.id, family.client_id,
       grant_row.tenant_id, grant_row.user_id, family.expires_at, current_user, true
FROM exomem_oauth_token_families AS family
JOIN exomem_oauth_grants AS grant_row ON grant_row.id = family.grant_id;

INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, grant_id, family_id, client_id,
  tenant_id, user_id, expires_at, database_role, backfilled
)
SELECT 'access_token', token.id, token.grant_id, token.family_id, token.client_id,
       grant_row.tenant_id, grant_row.user_id, token.expires_at, current_user, true
FROM exomem_oauth_access_tokens AS token
JOIN exomem_oauth_grants AS grant_row ON grant_row.id = token.grant_id;

INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, grant_id, family_id, client_id,
  tenant_id, user_id, expires_at, database_role, backfilled
)
SELECT 'refresh_token', token.id, family.grant_id, token.family_id, family.client_id,
       grant_row.tenant_id, grant_row.user_id, token.expires_at, current_user, true
FROM exomem_oauth_refresh_tokens AS token
JOIN exomem_oauth_token_families AS family ON family.id = token.family_id
JOIN exomem_oauth_grants AS grant_row ON grant_row.id = family.grant_id;

INSERT INTO exomem_cloud_issuance_log (
  credential_kind, credential_id, tenant_id, user_id, database_role, backfilled
)
SELECT 'service_credential', credential.id, credential.tenant_id, tenant.owner_user_id, current_user, true
FROM exomem_cloud_service_credentials AS credential
JOIN exomem_tenants AS tenant ON tenant.id = credential.tenant_id;

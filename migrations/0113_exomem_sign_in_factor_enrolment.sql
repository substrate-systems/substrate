-- Sign-in factors, the feature release's schema: what 0112 left for enrolment and recovery.
--
-- 1. An authenticator-app enrolment that the owner has not yet confirmed is a row with
--    confirmed_at NULL and an expiry 10 minutes ahead, encrypted like a confirmed one. Only a
--    confirmed app counts as a factor, so the session rule is replaced, and the factor tables'
--    tenant lock also covers the updates that make, move or end a factor.
-- 2. A second step that an invitation opened remembers the invitation, which is admitted only in
--    the transaction that completes the step.
-- 3. The shared tenant predicate refuses every token and service credential of an account
--    pending enrolment.
-- 4. A new assistant grant is refused while the account is pending enrolment.
-- 5. The account keeps Home's "Not now", its last recovery and when the owner saw that recovery's
--    list of disconnected apps.
-- 6. The outbox learns the factor notice and the session email check.
-- It only adds or replaces, so the preparatory build keeps running on it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_totp_authenticators
  ADD COLUMN confirmed_at timestamptz,
  ADD COLUMN expires_at timestamptz;
-- No enrolment was offered before this migration; a row that exists came from a direct insert and
-- counted as a factor under 0112, so it stays one.
UPDATE exomem_totp_authenticators SET confirmed_at = created_at WHERE confirmed_at IS NULL;
ALTER TABLE exomem_totp_authenticators
  ADD CONSTRAINT exomem_totp_authenticators_confirmed_or_expiring
    CHECK ((confirmed_at IS NULL) = (expires_at IS NOT NULL));
CREATE INDEX exomem_totp_authenticators_unconfirmed_expiry_idx
  ON exomem_totp_authenticators (expires_at) WHERE confirmed_at IS NULL;

-- The invitation behind a second step, by its token digest, as exomem_invites stores it.
ALTER TABLE exomem_sign_in_pending
  ADD COLUMN invite_digest bytea CHECK (octet_length(invite_digest) = 32);

-- The session rule of 0112, unchanged except that an authenticator app counts only once confirmed:
-- refused while the tenant is pending enrolment, or when it holds a factor and the methods name
-- none that it holds. A passkey counts while active; a confirmed app until removed, locked or not.
-- A marketplace reviewer's tenant is exempt.
CREATE OR REPLACE FUNCTION exomem_owner_session_refused(target_tenant uuid, methods text[])
RETURNS boolean LANGUAGE sql STABLE AS $function$
  SELECT COALESCE((
    SELECT NOT tenant.marketplace_reviewer_purpose AND (
      tenant.factors_pending_since IS NOT NULL
      OR (
        (held.passkey OR held.app)
        AND NOT (
          ('passkey' = ANY (methods) AND held.passkey)
          OR ('totp' = ANY (methods) AND held.app)
        )
      )
    )
    FROM exomem_tenants AS tenant
    CROSS JOIN LATERAL (
      SELECT
        EXISTS (
          SELECT 1 FROM exomem_passkeys AS passkey
          WHERE passkey.tenant_id = tenant.id AND passkey.revoked_at IS NULL
        ) AS passkey,
        EXISTS (
          SELECT 1 FROM exomem_totp_authenticators AS app
          WHERE app.tenant_id = tenant.id AND app.removed_at IS NULL
            AND app.confirmed_at IS NOT NULL
        ) AS app
    ) AS held
    WHERE tenant.id = target_tenant
  ), false)
$function$;

-- Confirming an app makes it a factor, so the update takes 0112's tenant lock as an insert does;
-- so does any update that moves a factor or ends one. The application already holds the tenant
-- row FOR UPDATE at each of these updates; the trigger keeps the order on a path that forgets.
CREATE TRIGGER exomem_passkeys_lock_tenant_on_update
  BEFORE UPDATE OF tenant_id, revoked_at ON exomem_passkeys
  FOR EACH ROW EXECUTE FUNCTION exomem_sign_in_factor_lock_tenant();
CREATE TRIGGER exomem_totp_authenticators_lock_tenant_on_update
  BEFORE UPDATE OF tenant_id, confirmed_at, removed_at ON exomem_totp_authenticators
  FOR EACH ROW EXECUTE FUNCTION exomem_sign_in_factor_lock_tenant();

-- As 0088, plus pending enrolment: a token or service credential of a recovered account reaches
-- no cell until a new factor, including one issued in a race with the recovery. The predicate
-- already reads this tenant row by primary key, so the check adds no query. The gateway's column
-- grant on factors_pending_since comes from scripts/exomem-cloud-grants.sql.
CREATE OR REPLACE FUNCTION exomem_cloud_tenant_access_allowed(target_tenant uuid, target_owner uuid)
RETURNS boolean LANGUAGE sql STABLE AS $function$
  SELECT EXISTS (
    SELECT 1 FROM exomem_tenants AS tenant
    WHERE tenant.id = target_tenant
      AND tenant.status NOT IN ('deletion_pending', 'deleted')
      AND tenant.factors_pending_since IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM exomem_oauth_account_blocks AS block
        WHERE block.tenant_id = tenant.id AND block.owner_user_id = target_owner
      )
  )
$function$;

-- A new assistant grant waits for a recovery that holds the tenant row and is then refused: one
-- that committed after the recovery revoked every grant would come alive at the new factor. The
-- upsert's conflict path fires this trigger too. Families and tokens need no trigger: the token
-- lookup requires a live grant, and no path revives a revoked one. Cost per grant write: one
-- primary-key read with a row lock that only a tenant FOR UPDATE blocks.
CREATE FUNCTION exomem_oauth_grants_refuse_pending_enrolment() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  pending timestamptz;
BEGIN
  -- Lock by id alone: a WHERE on the pending column would skip the row unlocked when it is unset.
  SELECT factors_pending_since INTO pending
  FROM exomem_tenants WHERE id = NEW.tenant_id FOR SHARE;
  IF pending IS NOT NULL THEN
    RAISE EXCEPTION 'grant refused: the account is pending enrolment after a recovery'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exomem_oauth_grants_not_pending_enrolment';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_oauth_grants_not_pending_enrolment
  BEFORE INSERT ON exomem_oauth_grants
  FOR EACH ROW EXECUTE FUNCTION exomem_oauth_grants_refuse_pending_enrolment();

-- Home's recommendation is dismissed per account, not per browser. recovered_at is the recovery
-- transaction's now(), which is also every grant's revoked_at that the recovery wrote: Home and the
-- recovery email list those apps until the owner acknowledges the list.
ALTER TABLE exomem_tenants
  ADD COLUMN factor_recommendation_dismissed_at timestamptz,
  ADD COLUMN recovered_at timestamptz,
  ADD COLUMN recovery_acknowledged_at timestamptz;

-- The recovery revokes, and Home lists, an account's grants by tenant and revocation time. The table
-- holds one row per app connection at the product's 10,000-account target, so a plain build is brief.
CREATE INDEX exomem_oauth_grants_tenant_revoked_idx ON exomem_oauth_grants (tenant_id, revoked_at);

-- The list repeats migration 0098's, plus the two kinds. NOT VALID: the new list is a superset, so
-- existing rows hold and the outbox needs no scan under the lock.
ALTER TABLE exomem_email_outbox DROP CONSTRAINT exomem_email_outbox_kind_check;
ALTER TABLE exomem_email_outbox ADD CONSTRAINT exomem_email_outbox_kind_check CHECK (
  kind IN ('start', 'place_opened', 'waitlist', 'hold_reminder', 'ready', 'payment_failed',
    'subscription_ended', 'deletion_reminder', 'deleted', 'invitation', 'friend_invitation', 'covered_invitation',
    'invitation_reminder', 'invitation_used', 'invitation_ended',
    'email_change_confirmation', 'email_change_cancellation',
    'invitation_waiting', 'waitlist_still_waiting', 'app_signout',
    'maintenance_scheduled', 'incident_resolved', 'whats_new_digest',
    'sign_in_factor_notice', 'session_email_check')
) NOT VALID;

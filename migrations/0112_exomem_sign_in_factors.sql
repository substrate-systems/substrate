-- Sign-in factors: passkeys, an authenticator app, recovery and contact code keys, the second
-- step, recovery sessions, session email checks and used ceremony challenges.
--
-- This migration only adds. It ships in the preparatory release, before any account can enrol a
-- factor, so a later rollback of the feature release lands on a build whose database still
-- refuses an owner session from the emailed code alone for an account with a factor.
--
-- The session trigger is the guarantee: every path that inserts into exomem_sessions meets it,
-- including a path that the application's own check misses. The application's check is the
-- backstop that gives the readable answer. Both call exomem_owner_session_refused, so the rule
-- lives here once.
SET LOCAL lock_timeout = '5s';

-- The account's WebAuthn user handle: 32 random bytes, set at its first passkey registration.
-- factors_pending_since is set by a recovery and cleared by the first new factor.
ALTER TABLE exomem_tenants
  ADD COLUMN webauthn_user_handle bytea UNIQUE,
  ADD COLUMN factors_pending_since timestamptz;
ALTER TABLE exomem_tenants
  ADD CONSTRAINT exomem_tenants_webauthn_user_handle_length
    CHECK (octet_length(webauthn_user_handle) = 32) NOT VALID;

-- The sign-in methods a session can name: the emailed code, a passkey, the authenticator app
-- (totp), a code key or an invitation. Owner and recovery sessions both check against it.
CREATE FUNCTION exomem_auth_methods_known(methods text[])
RETURNS boolean LANGUAGE sql IMMUTABLE AS $function$
  SELECT methods <@ ARRAY['email_code', 'passkey', 'totp', 'code_key', 'invitation']::text[]
$function$;

-- How and when a session authenticated. auth_methods names the methods of the sign-in that
-- created the session. A session from before this migration names none, and so does every new
-- session until task 6.3 records the methods at sign-in: such a session holds no mailbox proof
-- and no factor check. factor_check_misses is the session's own authenticator-app budget.
ALTER TABLE exomem_sessions
  ADD COLUMN authenticated_at timestamptz,
  ADD COLUMN auth_methods text[] NOT NULL DEFAULT '{}',
  ADD COLUMN factor_checked_at timestamptz,
  ADD COLUMN factor_check_misses integer NOT NULL DEFAULT 0,
  ADD COLUMN sign_in_check_used_at timestamptz;
-- NOT VALID: every existing row holds the defaults, which pass, and validating would scan the
-- table under the lock that ADD COLUMN holds. New and updated rows are checked.
ALTER TABLE exomem_sessions
  ADD CONSTRAINT exomem_sessions_auth_methods_known
    CHECK (exomem_auth_methods_known(auth_methods)) NOT VALID,
  ADD CONSTRAINT exomem_sessions_factor_check_misses_nonnegative
    CHECK (factor_check_misses >= 0) NOT VALID;

-- A passkey row is kept after removal, so the tenant lock can read its status. The credential ID
-- stays unique across accounts after revocation. prf_enabled is unknown when the browser
-- returned no PRF result, never no.
CREATE TABLE exomem_passkeys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  credential_id bytea NOT NULL UNIQUE
    CHECK (octet_length(credential_id) BETWEEN 1 AND 1023),
  public_key bytea NOT NULL,
  algorithm integer NOT NULL,
  sign_count bigint NOT NULL DEFAULT 0 CHECK (sign_count BETWEEN 0 AND 4294967295),
  transports text[] NOT NULL DEFAULT '{}',
  aaguid uuid NOT NULL,
  attachment text CHECK (attachment IN ('platform', 'cross-platform')),
  backup_eligible boolean NOT NULL,
  backup_state boolean NOT NULL,
  user_verified boolean NOT NULL,
  prf_enabled text NOT NULL DEFAULT 'unknown' CHECK (prf_enabled IN ('yes', 'no', 'unknown')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  -- The owner is emailed once per passkey after a counter that went backwards.
  counter_refusal_notified_at timestamptz,
  revoked_at timestamptz,
  revoked_cause text CHECK (revoked_cause IN ('owner', 'recovery', 'keys_side')),
  CHECK ((revoked_at IS NULL) = (revoked_cause IS NULL))
);
-- One index serves the active-passkey reads (the session trigger, the second step) and the
-- account-deletion scrub, which also deletes revoked rows.
CREATE INDEX exomem_passkeys_tenant_idx ON exomem_passkeys (tenant_id);

-- The authenticator app. A locked app still counts as a factor; only removal ends it.
CREATE TABLE exomem_totp_authenticators (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  secret_envelope jsonb NOT NULL CHECK (jsonb_typeof(secret_envelope) = 'object'),
  last_accepted_step bigint CHECK (last_accepted_step >= 0),
  consecutive_misses integer NOT NULL DEFAULT 0 CHECK (consecutive_misses >= 0),
  locked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);
CREATE UNIQUE INDEX exomem_totp_authenticators_active_tenant_idx
  ON exomem_totp_authenticators (tenant_id) WHERE removed_at IS NULL;
CREATE INDEX exomem_totp_authenticators_tenant_idx ON exomem_totp_authenticators (tenant_id);

-- A code key is the Ed25519 public key that the client derives from a recovery or contact code.
-- The version is unique within the account across both kinds.
CREATE TABLE exomem_code_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('recovery', 'contact')),
  version integer NOT NULL CHECK (version > 0),
  public_key bytea NOT NULL CHECK (octet_length(public_key) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (tenant_id, version)
);
CREATE UNIQUE INDEX exomem_code_keys_active_kind_idx
  ON exomem_code_keys (tenant_id, kind) WHERE revoked_at IS NULL;

-- The second step: a pending sign-in bound to an HTTP-only cookie (secret_digest), carrying the
-- form nonce of the app's request. It grants nothing else.
CREATE TABLE exomem_sign_in_pending (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  secret_digest bytea NOT NULL UNIQUE CHECK (octet_length(secret_digest) = 32),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  form_nonce text CHECK (char_length(form_nonce) BETWEEN 1 AND 256),
  tries integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  recovery_challenge bytea CHECK (octet_length(recovery_challenge) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX exomem_sign_in_pending_tenant_idx ON exomem_sign_in_pending (tenant_id);
CREATE INDEX exomem_sign_in_pending_expiry_idx ON exomem_sign_in_pending (expires_at);

-- A recovery session has its own table and cookie, as the access log's sessions do, so the
-- owner-session code never reads it.
CREATE TABLE exomem_recovery_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  session_digest bytea NOT NULL UNIQUE CHECK (octet_length(session_digest) = 32),
  csrf_digest bytea NOT NULL CHECK (octet_length(csrf_digest) = 32),
  auth_methods text[] NOT NULL DEFAULT '{}' CHECK (exomem_auth_methods_known(auth_methods)),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  sign_in_check_used_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX exomem_recovery_sessions_tenant_idx ON exomem_recovery_sessions (tenant_id);
CREATE INDEX exomem_recovery_sessions_expiry_idx ON exomem_recovery_sessions (expires_at);

-- An emailed six-digit check bound to exactly one owner or recovery session. Only its HMAC is
-- stored. Deleting the session deletes its checks.
CREATE TABLE exomem_session_email_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid REFERENCES exomem_sessions(id) ON DELETE CASCADE,
  recovery_session_id uuid REFERENCES exomem_recovery_sessions(id) ON DELETE CASCADE,
  code_digest bytea NOT NULL CHECK (octet_length(code_digest) = 32),
  tries integer NOT NULL DEFAULT 0 CHECK (tries >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  passed_at timestamptz,
  used_at timestamptz,
  CHECK (num_nonnulls(session_id, recovery_session_id) = 1),
  CHECK (expires_at > created_at),
  CHECK (used_at IS NULL OR passed_at IS NOT NULL)
);
CREATE INDEX exomem_session_email_checks_session_idx
  ON exomem_session_email_checks (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX exomem_session_email_checks_recovery_session_idx
  ON exomem_session_email_checks (recovery_session_id) WHERE recovery_session_id IS NOT NULL;
CREATE INDEX exomem_session_email_checks_expiry_idx ON exomem_session_email_checks (expires_at);

-- A ceremony challenge or a ceremony proof, recorded once until it could no longer verify.
CREATE TABLE exomem_sign_in_used_challenges (
  challenge_digest bytea PRIMARY KEY CHECK (octet_length(challenge_digest) = 32),
  expires_at timestamptz NOT NULL
);
CREATE INDEX exomem_sign_in_used_challenges_expiry_idx
  ON exomem_sign_in_used_challenges (expires_at);

-- True when an owner session with these methods must not be created for this tenant: the tenant
-- is pending enrolment, whatever the methods, or it holds a factor and the methods name none that
-- it holds. A passkey counts only while active; an authenticator app counts until removed, locked
-- or not. A marketplace reviewer's tenant is exempt. An account without a factor needs none, so a
-- session that names one passes there: refusing it would only sign out an owner who removed the
-- last factor. STABLE, so it reads with its caller's snapshot: call it in a statement after the
-- one that locked the tenant row, never in the locking statement itself.
CREATE FUNCTION exomem_owner_session_refused(target_tenant uuid, methods text[])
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
        ) AS app
    ) AS held
    WHERE tenant.id = target_tenant
  ), false)
$function$;

-- The share lock is its own statement: the check that follows takes a new snapshot, so it sees a
-- factor or a recovery that committed while this insert waited for the lock. A factor insert
-- (the trigger below) and a recovery's tenant update both conflict with this share lock, so
-- neither interleaves with a session insert, whatever lock the application takes.
CREATE FUNCTION exomem_sessions_require_second_factor() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1 FROM exomem_tenants WHERE id = NEW.tenant_id FOR SHARE;
  IF exomem_owner_session_refused(NEW.tenant_id, NEW.auth_methods) THEN
    RAISE EXCEPTION 'owner session refused: the account needs its second factor'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exomem_sessions_second_factor';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_sessions_second_factor
  BEFORE INSERT ON exomem_sessions
  FOR EACH ROW EXECUTE FUNCTION exomem_sessions_require_second_factor();

-- A new passkey or authenticator app locks its tenant row in a mode that conflicts with the
-- session trigger's FOR SHARE, so a factor and an emailed-code-only session can never both commit
-- unseen by each other, even on a path that forgets the application's tenant lock. NO KEY UPDATE,
-- not UPDATE: other rows that reference the tenant take FOR KEY SHARE in their foreign-key checks,
-- and need not wait for an enrolment.
-- A marketplace reviewer's tenant holds no factor: the session rule exempts it.
CREATE FUNCTION exomem_sign_in_factor_lock_tenant() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  reviewer boolean;
BEGIN
  SELECT marketplace_reviewer_purpose INTO reviewer
  FROM exomem_tenants WHERE id = NEW.tenant_id FOR NO KEY UPDATE;
  IF reviewer THEN
    RAISE EXCEPTION 'a marketplace reviewer''s account holds no sign-in factor'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exomem_sign_in_factor_not_reviewer';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER exomem_passkeys_lock_tenant
  BEFORE INSERT ON exomem_passkeys
  FOR EACH ROW EXECUTE FUNCTION exomem_sign_in_factor_lock_tenant();
CREATE TRIGGER exomem_totp_authenticators_lock_tenant
  BEFORE INSERT ON exomem_totp_authenticators
  FOR EACH ROW EXECUTE FUNCTION exomem_sign_in_factor_lock_tenant();

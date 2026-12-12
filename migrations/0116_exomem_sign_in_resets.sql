-- The seven-day notified sign-in reset (change `add-sign-in-reset`): an owner who lost every
-- factor starts a reset after a correct emailed code; the account warns for seven days, then the
-- reset opens for another seven and its finish removes every passkey, the authenticator app and
-- the code keys. Any factor or code proof after the start cancels it, in the database, so a proof
-- on any path wins over a finish on another.

-- `state` is the closed protocol set the lifecycle knows; `cancel_reason` the closed set of ways
-- a reset ends without finishing. A waiting reset has no `ended_at`; every ended state carries
-- one. `cancel_reason` belongs to `cancelled` alone. `owner_proved` is generated from the reason:
-- every reason but `lock` proves the owner (a factor or a code — a Home cancel is the
-- `factor_check` trigger) and sets the restart block. The owner-proved methods also appear as
-- session `auth_methods` in the sign-in trigger's WHEN array below — the two name each other.
CREATE TABLE exomem_sign_in_resets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'waiting'
    CHECK (state IN ('waiting', 'cancelled', 'expired', 'finished')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  reminded_at timestamptz,
  due_notified_at timestamptz,
  ended_at timestamptz,
  cancel_reason text
    CHECK (cancel_reason IN ('factor_sign_in', 'factor_check', 'recovery', 'code_key', 'app_code', 'lock')),
  owner_proved boolean NOT NULL GENERATED ALWAYS AS
    -- Every reason but `lock` proves a factor or a code, so a new owner-proved reason needs no
    -- edit here. The sign-in trigger's WHEN array below is the session-methods form of the
    -- factor half, not a copy: the two name each other.
    (cancel_reason IS NOT NULL AND cancel_reason <> 'lock') STORED,
  notified_at timestamptz,
  request_device_id text CHECK (char_length(request_device_id) <= 512),
  CHECK (due_at = requested_at + interval '168 hours'),
  CHECK (closes_at = due_at + interval '168 hours'),
  CHECK ((state = 'waiting') = (ended_at IS NULL)),
  CHECK ((state = 'cancelled') = (cancel_reason IS NOT NULL))
);

-- One waiting reset per tenant. The start's conflict on this index is the refusal; the cancel
-- triggers and the gateway's notice probe find the waiting row through it.
CREATE UNIQUE INDEX exomem_sign_in_resets_waiting_idx
  ON exomem_sign_in_resets (tenant_id) WHERE state = 'waiting';

-- The lifecycle sweep reads waiting rows by their due time (reminder, due notice, expiry).
CREATE INDEX exomem_sign_in_resets_due_idx
  ON exomem_sign_in_resets (due_at) WHERE state = 'waiting';

-- The sweep finds ended resets whose notice and event are still unsent.
CREATE INDEX exomem_sign_in_resets_unnotified_idx
  ON exomem_sign_in_resets (tenant_id) WHERE state <> 'waiting' AND notified_at IS NULL;

-- The restart block and the Home card probe owner-proved cancels by their end time on every
-- start, second-step read and Home load.
CREATE INDEX exomem_sign_in_resets_block_idx
  ON exomem_sign_in_resets (tenant_id, ended_at) WHERE state = 'cancelled' AND owner_proved;

-- The tenant key's own index: every reset read and the CASCADE delete find rows by tenant.
CREATE INDEX exomem_sign_in_resets_tenant_idx ON exomem_sign_in_resets (tenant_id);

-- The salt the cancel page's absent-uuid stand-ins derive under (sign-in-reset.ts). One random
-- row made once here — not the control-plane key — so a key rotation changes nothing an
-- observer of the page's answers could compare over time. No foreign keys, so data resets
-- never touch it.
CREATE TABLE exomem_sign_in_reset_absent_salt (
  id smallint PRIMARY KEY CHECK (id = 1),
  salt bytea NOT NULL CHECK (octet_length(salt) = 32)
);
INSERT INTO exomem_sign_in_reset_absent_salt (id, salt) VALUES (1, gen_random_bytes(32));

-- Each trigger records only the cancellation — state, reason and ended_at — and locks the
-- waiting reset row, found through its partial index; an owner-proved cancel then takes the
-- tenant row through the block trigger below. A session insert already takes the tenant row
-- FOR SHARE in 0112's trigger, which serializes it with a finish that holds the tenant row
-- FOR UPDATE. On a path that skips the application's tenant lock, a cancel and a finish can
-- still meet in opposite order; Postgres then detects the deadlock and aborts one.

-- An owner session created by a passkey, the app or a code key after the reset started. An
-- emailed-code session carries none of those methods. A fresh sign-in's authenticated_at is
-- this transaction's own now(), so it cancels even when its transaction opened before a
-- concurrent start committed; session rotation keeps the original authenticated_at, so a
-- rotated session cancels nothing.
CREATE FUNCTION exomem_sign_in_reset_cancel_on_session() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE exomem_sign_in_resets AS reset
    SET state = 'cancelled', cancel_reason = 'factor_sign_in', ended_at = now()
    WHERE reset.id = (
      SELECT waiting.id FROM exomem_sign_in_resets AS waiting
      WHERE waiting.tenant_id = NEW.tenant_id AND waiting.state = 'waiting'
        AND (waiting.requested_at < NEW.authenticated_at OR NEW.authenticated_at = now())
      FOR UPDATE
    );
  RETURN NULL;
END;
$$;

-- The method set is the session-auth_methods form of the owner-proved factor proofs named
-- above (`owner_proved` itself is every reason but `lock`).
CREATE TRIGGER exomem_sessions_cancel_reset
  AFTER INSERT ON exomem_sessions
  FOR EACH ROW
  WHEN (NEW.auth_methods && ARRAY['passkey', 'totp', 'code_key']::text[])
  EXECUTE FUNCTION exomem_sign_in_reset_cancel_on_session();

-- A factor check inside a live owner session, later than the reset's start.
CREATE FUNCTION exomem_sign_in_reset_cancel_on_factor_check() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE exomem_sign_in_resets AS reset
    SET state = 'cancelled', cancel_reason = 'factor_check', ended_at = now()
    WHERE reset.id = (
      SELECT waiting.id FROM exomem_sign_in_resets AS waiting
      WHERE waiting.tenant_id = NEW.tenant_id AND waiting.state = 'waiting'
        -- as on the session insert below: a check whose transaction opened before a
        -- concurrent start committed still cancels, a stale check timestamp does not.
        AND (waiting.requested_at < NEW.factor_checked_at OR NEW.factor_checked_at = now())
      FOR UPDATE
    );
  RETURN NULL;
END;
$$;

CREATE TRIGGER exomem_sessions_factor_check_cancels_reset
  AFTER UPDATE ON exomem_sessions
  FOR EACH ROW
  WHEN (NEW.factor_checked_at IS DISTINCT FROM OLD.factor_checked_at)
  EXECUTE FUNCTION exomem_sign_in_reset_cancel_on_factor_check();

-- A recovery session that holds a code-key proof. The insert and the update fire the same
-- function; the update fires only when auth_methods changed, so other session updates pay
-- nothing.
CREATE FUNCTION exomem_sign_in_reset_cancel_on_recovery() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE exomem_sign_in_resets AS reset
    SET state = 'cancelled', cancel_reason = 'recovery', ended_at = now()
    WHERE reset.id = (
      SELECT waiting.id FROM exomem_sign_in_resets AS waiting
      WHERE waiting.tenant_id = NEW.tenant_id AND waiting.state = 'waiting'
        AND 'code_key' = ANY (NEW.auth_methods)
      FOR UPDATE
    );
  RETURN NULL;
END;
$$;

CREATE TRIGGER exomem_recovery_sessions_cancel_reset_insert
  AFTER INSERT ON exomem_recovery_sessions
  FOR EACH ROW
  WHEN ('code_key' = ANY (NEW.auth_methods))
  EXECUTE FUNCTION exomem_sign_in_reset_cancel_on_recovery();

CREATE TRIGGER exomem_recovery_sessions_cancel_reset_update
  AFTER UPDATE ON exomem_recovery_sessions
  FOR EACH ROW
  WHEN (NEW.auth_methods IS DISTINCT FROM OLD.auth_methods)
  EXECUTE FUNCTION exomem_sign_in_reset_cancel_on_recovery();

-- The restart block: an owner-proved cancel stops new starts until the account email changes,
-- a fresh factor check lifts it on Home, or it ages out — the block stands for
-- SIGN_IN_RESET_BLOCK_MS in access-limits.ts (180 days) after the cancel that set it, computed
-- at read. A thief who
-- holds the mailbox can also cancel the email-change link sent to it, so no short wait would
-- let the owner escape the restarts. The trigger sets the block on every owner-proved cancel,
-- wherever the cancel came from; the email-change completion and the Home lift clear it.
ALTER TABLE exomem_tenants ADD COLUMN sign_in_reset_blocked_at timestamptz;

CREATE FUNCTION exomem_sign_in_reset_block_on_cancel() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE exomem_tenants AS tenant
    SET sign_in_reset_blocked_at = NEW.ended_at
    WHERE tenant.id = NEW.tenant_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER exomem_sign_in_resets_block_on_cancel
  AFTER UPDATE OF state ON exomem_sign_in_resets
  FOR EACH ROW
  WHEN (NEW.state = 'cancelled' AND NEW.owner_proved)
  EXECUTE FUNCTION exomem_sign_in_reset_block_on_cancel();

-- The reset's finish revokes passkeys with the cause `reset`; the list repeats 0112's, plus it.
-- NOT VALID: the new list is a superset, so existing rows hold and the table needs no scan.
ALTER TABLE exomem_passkeys DROP CONSTRAINT exomem_passkeys_revoked_cause_check;
ALTER TABLE exomem_passkeys ADD CONSTRAINT exomem_passkeys_revoked_cause_check
  CHECK (revoked_cause IN ('owner', 'recovery', 'keys_side', 'reset')) NOT VALID;

-- The outbox gains the six reset emails: start, reminder, due, cancelled, expired, finished.
-- NOT VALID as above.
ALTER TABLE exomem_email_outbox DROP CONSTRAINT exomem_email_outbox_kind_check;
ALTER TABLE exomem_email_outbox ADD CONSTRAINT exomem_email_outbox_kind_check CHECK (
  kind IN ('start', 'place_opened', 'waitlist', 'hold_reminder', 'ready', 'payment_failed',
    'subscription_ended', 'deletion_reminder', 'deleted', 'invitation', 'friend_invitation', 'covered_invitation',
    'invitation_reminder', 'invitation_used', 'invitation_ended',
    'email_change_confirmation', 'email_change_cancellation',
    'invitation_waiting', 'waitlist_still_waiting', 'app_signout',
    'maintenance_scheduled', 'incident_resolved', 'whats_new_digest',
    'sign_in_factor_notice', 'session_email_check',
    'sign_in_reset_started', 'sign_in_reset_reminder', 'sign_in_reset_due',
    'sign_in_reset_cancelled', 'sign_in_reset_expired', 'sign_in_reset_finished')
) NOT VALID;

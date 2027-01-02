-- email-owner-on-new-browser: the browsers that signed an owner in, and the email a new one sends.
-- The browser holds a random token in a cookie. Only a digest that binds it to the account is here.

SET LOCAL lock_timeout = '5s';

-- A browser that signed in before this migration proves it with its sign-in device cookie, which
-- holds the time of its issue. The accounts of today accept such a cookie up to now. Later accounts
-- hold NULL, and so does an account that forgot its browsers: their cookies prove nothing here.
-- Device cookies last 400 days, so the column and its rule can go 400 days after the release.
-- This stands before the new table, whose reference takes a weaker lock on exomem_tenants. Taking
-- the strongest lock first leaves no order in which a sign-in and this migration wait for each other.
ALTER TABLE exomem_tenants
  ADD COLUMN device_cookie_counts_until timestamptz DEFAULT now();
ALTER TABLE exomem_tenants
  ALTER COLUMN device_cookie_counts_until DROP DEFAULT;

CREATE TABLE exomem_recorded_browsers (
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  browser_digest bytea NOT NULL CHECK (octet_length(browser_digest) = 32),
  last_signed_in_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, browser_digest)
);

-- For the prune of rows without a sign-in for 400 days.
CREATE INDEX exomem_recorded_browsers_last_signed_in_idx
  ON exomem_recorded_browsers (last_signed_in_at);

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
    'sign_in_reset_cancelled', 'sign_in_reset_expired', 'sign_in_reset_finished',
    'tenant_lock_notice', 'new_browser_sign_in')
) NOT VALID;

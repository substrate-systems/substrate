-- Tenant-lock wraps, password-check failure budget and lock notices
-- (make-cloud-cells-operator-resistant D3). Dark launch: nothing reads or writes these tables
-- unless EXOMEM_TENANT_LOCK is on.

ALTER TABLE exomem_tenant_lock_keys
  ADD COLUMN root_key_version integer CHECK (root_key_version >= 1),
  ADD COLUMN key_check_value bytea CHECK (octet_length(key_check_value) = 16),
  ADD COLUMN warning_acknowledged_at timestamptz,
  ADD COLUMN saved_code_confirmed_at timestamptz,
  ADD COLUMN enable_notice_queued_at timestamptz;

ALTER TABLE exomem_tenant_lock_keys
  ADD CONSTRAINT exomem_tenant_lock_keys_cell_tenant_key UNIQUE (cell_id, tenant_id);

ALTER TABLE exomem_tenant_lock_keys
  ADD CONSTRAINT exomem_tenant_lock_keys_registration_material_check CHECK (
    (ceremony_public_key IS NULL) = (key_check_value IS NULL)
    AND (ceremony_public_key IS NULL) = (root_key_version IS NULL)
    AND (ceremony_public_key IS NULL) = (warning_acknowledged_at IS NULL)
  );

ALTER TABLE exomem_tenant_lock_keys
  ADD CONSTRAINT exomem_tenant_lock_keys_enable_notice_check CHECK (
    enable_notice_queued_at IS NULL OR first_tenant_locked_statement_at IS NOT NULL
  );

CREATE TABLE exomem_tenant_lock_wraps (
  wrap_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cell_id text NOT NULL,
  tenant_id uuid NOT NULL,
  FOREIGN KEY (cell_id, tenant_id) REFERENCES exomem_tenant_lock_keys (cell_id, tenant_id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('prf_passkey', 'password', 'recovery_code', 'contact_code')),
  credential_id bytea REFERENCES exomem_passkeys(credential_id) ON DELETE CASCADE,
  code_key_id uuid REFERENCES exomem_code_keys(id) ON DELETE CASCADE,
  pending_code_key_kind text CHECK (pending_code_key_kind IN ('recovery', 'contact')),
  pending_code_key_version integer CHECK (pending_code_key_version BETWEEN 1 AND 4294967295),
  pending_code_key_public_key bytea CHECK (octet_length(pending_code_key_public_key) = 32),
  wrap_format_version smallint NOT NULL CHECK (wrap_format_version = 1),
  root_key_version integer NOT NULL CHECK (root_key_version >= 1),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) = 61 AND get_byte(ciphertext, 0) = 1),
  prf_salt bytea CHECK (octet_length(prf_salt) = 32),
  password_salt bytea CHECK (octet_length(password_salt) = 16),
  argon2_memory_kib integer CHECK (argon2_memory_kib BETWEEN 65536 AND 262144),
  argon2_iterations integer CHECK (argon2_iterations BETWEEN 3 AND 8),
  argon2_parallelism integer CHECK (argon2_parallelism BETWEEN 4 AND 8),
  check_public_key bytea CHECK (octet_length(check_public_key) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (
      method = 'prf_passkey'
      AND credential_id IS NOT NULL AND prf_salt IS NOT NULL
      AND code_key_id IS NULL AND password_salt IS NULL
      AND pending_code_key_kind IS NULL AND pending_code_key_version IS NULL
      AND pending_code_key_public_key IS NULL
      AND argon2_memory_kib IS NULL AND argon2_iterations IS NULL AND argon2_parallelism IS NULL
      AND check_public_key IS NULL
    ) OR (
      method = 'password'
      AND password_salt IS NOT NULL AND argon2_memory_kib IS NOT NULL
      AND argon2_iterations IS NOT NULL AND argon2_parallelism IS NOT NULL
      AND check_public_key IS NOT NULL
      AND credential_id IS NULL AND prf_salt IS NULL AND code_key_id IS NULL
      AND pending_code_key_kind IS NULL AND pending_code_key_version IS NULL
      AND pending_code_key_public_key IS NULL
    ) OR (
      method IN ('recovery_code', 'contact_code')
      AND (
        (code_key_id IS NOT NULL AND pending_code_key_kind IS NULL
          AND pending_code_key_version IS NULL AND pending_code_key_public_key IS NULL)
        OR (code_key_id IS NULL AND pending_code_key_kind IS NOT NULL
          AND pending_code_key_version IS NOT NULL AND pending_code_key_public_key IS NOT NULL)
      )
      AND (pending_code_key_kind IS NULL OR pending_code_key_kind = substring(method from 1 for position('_' in method) - 1))
      AND credential_id IS NULL AND prf_salt IS NULL AND password_salt IS NULL
      AND argon2_memory_kib IS NULL AND argon2_iterations IS NULL AND argon2_parallelism IS NULL
      AND check_public_key IS NULL
    )
  )
);

CREATE UNIQUE INDEX exomem_tenant_lock_wraps_passkey_idx
  ON exomem_tenant_lock_wraps (cell_id, credential_id) WHERE method = 'prf_passkey';
CREATE UNIQUE INDEX exomem_tenant_lock_wraps_password_idx
  ON exomem_tenant_lock_wraps (cell_id) WHERE method = 'password';
CREATE UNIQUE INDEX exomem_tenant_lock_wraps_recovery_idx
  ON exomem_tenant_lock_wraps (cell_id) WHERE method = 'recovery_code';
CREATE UNIQUE INDEX exomem_tenant_lock_wraps_contact_idx
  ON exomem_tenant_lock_wraps (cell_id) WHERE method = 'contact_code';
CREATE INDEX exomem_tenant_lock_wraps_tenant_idx ON exomem_tenant_lock_wraps (tenant_id);

CREATE TABLE exomem_tenant_lock_password_failures (
  tenant_id uuid PRIMARY KEY REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  cell_id text NOT NULL REFERENCES exomem_cloud_cells(cell_id) ON DELETE CASCADE,
  window_started_at timestamptz,
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 50),
  paused_until timestamptz,
  notice_queued_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((failures = 0) = (window_started_at IS NULL))
);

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
    'tenant_lock_notice')
) NOT VALID;

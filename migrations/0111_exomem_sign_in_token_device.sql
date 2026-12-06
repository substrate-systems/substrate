-- The browser behind an owner's sign-in code, so a new request no longer voids every other code.
--
-- A start request used to revoke every live sign-in token of the account, so a stranger's request
-- voided the owner's code in another browser. Now a new token replaces only earlier tokens of the
-- same browser: the same browser challenge, or the same known browser (its device cookie).
-- sign_in_device_digest is the SHA-256 of that browser's device budget key, or NULL for a browser
-- without a valid device cookie for the account. The application always writes a 32-byte digest,
-- so the column has no CHECK, which would scan the table under its lock.
--
-- The index serves the per-account read of live tokens when a new token replaces earlier ones;
-- only live rows are in it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_access_tokens
  ADD COLUMN sign_in_device_digest bytea;

CREATE INDEX exomem_access_tokens_live_tenant_idx
  ON exomem_access_tokens (tenant_id, created_at DESC)
  WHERE purpose = 'magic_link' AND consumed_at IS NULL AND revoked_at IS NULL;

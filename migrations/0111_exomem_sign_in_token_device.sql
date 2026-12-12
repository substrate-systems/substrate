-- The browser behind an owner's sign-in code, so a new request no longer voids every other code.
--
-- A start request used to revoke every live sign-in token of the account, so a stranger's request
-- voided the owner's code in another browser. Now a new token replaces only earlier tokens of the
-- same browser: the same browser key (the start receipt's), or the same known browser (its device
-- cookie). Each request mints a new challenge, so the challenge cannot name the browser.
-- start_browser_digest is the SHA-256 of the receipt's browser key, or NULL when the request had
-- none. sign_in_device_digest is the SHA-256 of that browser's device budget key, or NULL for a
-- browser without a valid device cookie for the account. The application always writes 32-byte
-- digests, so the columns have no CHECK, which would scan the table under its lock.
--
-- The index serves the read that a new token makes of the account's unexpired, unused tokens, to
-- replace the earlier ones of the same browser: its range on expires_at skips the expired tokens,
-- which are never revoked and grow with every unused code. Used and revoked rows are not in it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_access_tokens
  ADD COLUMN start_browser_digest bytea,
  ADD COLUMN sign_in_device_digest bytea;

CREATE INDEX exomem_access_tokens_live_tenant_idx
  ON exomem_access_tokens (tenant_id, expires_at)
  WHERE purpose = 'magic_link' AND consumed_at IS NULL AND revoked_at IS NULL;

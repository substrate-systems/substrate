-- The browser behind an owner's sign-in code, so a new request no longer voids every other code.
--
-- A start request used to revoke every live sign-in token of the account, so a stranger's request
-- voided the owner's code in another browser. Now a new token replaces only earlier tokens of the
-- same browser: the same browser challenge, or the same known browser (its device cookie).
-- sign_in_device_digest is the SHA-256 of that browser's device budget key, or NULL for a browser
-- that never signed in to the account. Codes from such unknown browsers are kept to the newest
-- three per account, so a stranger cannot pile them up, and never push out a known browser's code.
--
-- The index serves that per-account read of live tokens, newest first; only live rows are in it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_access_tokens
  ADD COLUMN sign_in_device_digest bytea
    CHECK (sign_in_device_digest IS NULL OR octet_length(sign_in_device_digest) = 32);

CREATE INDEX exomem_access_tokens_live_tenant_idx
  ON exomem_access_tokens (tenant_id, created_at DESC)
  WHERE purpose = 'magic_link' AND consumed_at IS NULL AND revoked_at IS NULL;

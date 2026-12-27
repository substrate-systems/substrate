-- Pending app authorizations share a fixed number of places (share-pending-app-authorizations).
-- The digest names the network that holds a place. It is keyed, and it is cleared
-- when the request is used.

-- A statement that waits for a lock blocks every request queued behind it, so the migration fails
-- after five seconds instead.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_oauth_authorization_transactions
  ADD COLUMN network_digest bytea CHECK (octet_length(network_digest) = 32);

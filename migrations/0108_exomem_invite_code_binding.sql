-- The six-digit code in a new person's start or invitation email.
--
-- The code is derived from the link's token digest and the control-plane key, so it is never
-- stored. Two columns hold what the code needs beside it:
--
-- browser_challenge_digest names the browser that asked for the email: the digest of the
-- challenge that the start request put in that browser's cookie. Only that browser can use the
-- code. NULL means no email carrying a code was sent for this invitation, and the link, which
-- never reads this column, opens it from any browser as before.
-- code_attempts counts the tries made with a code against this invitation's current link, each
-- counted before it is compared, so the cap holds under a burst of guesses. NULL means none yet.
--
-- The index lets the code route find the live invitation of one browser's challenge without
-- reading every live invitation, and only live bound rows are in it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_invites
  ADD COLUMN browser_challenge_digest bytea
    CHECK (browser_challenge_digest IS NULL OR octet_length(browser_challenge_digest) = 32),
  ADD COLUMN code_attempts integer;

CREATE INDEX exomem_invites_live_challenge_idx
  ON exomem_invites (browser_challenge_digest)
  WHERE browser_challenge_digest IS NOT NULL AND consumed_at IS NULL AND revoked_at IS NULL;

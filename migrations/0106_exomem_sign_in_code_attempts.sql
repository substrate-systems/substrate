-- The six-digit sign-in code in an owner's emailed link.
--
-- The code is derived from the link's token digest and the control-plane key, so it is never stored.
-- code_attempts counts the tries made with a code against this link, each counted before it is
-- compared, so the cap holds under a burst of guesses. NULL means none yet. The link itself
-- never reads this column.
--
-- The index lets the code route find the live link of one browser's challenge without reading
-- every live link, and only live rows are in it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE exomem_access_tokens
  ADD COLUMN code_attempts integer
    CHECK (code_attempts IS NULL OR code_attempts >= 0);

CREATE INDEX exomem_access_tokens_live_challenge_idx
  ON exomem_access_tokens (browser_challenge_digest)
  WHERE purpose = 'magic_link' AND consumed_at IS NULL AND revoked_at IS NULL;

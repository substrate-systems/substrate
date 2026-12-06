-- One six-digit code for each start request that a new person's start or invitation email answers.
--
-- Each row is its own credential: token_digest is the digest of a random value that never leaves
-- the server, and the code is derived from it and the control-plane key, so no code is stored. A
-- start request no longer replaces the invitation's own token, so the link in an operator's
-- invitation email keeps working whoever asks to start for that address.
--
-- browser_challenge_digest names the browser that asked: only that browser can use the code.
-- code_attempts counts the tries, each counted before it is compared, so the cap holds under a
-- burst. expires_at is when the browser's challenge ends, the deadline the email prints.
-- sent_at is when the email carrying the code was sent; the code works only after that.
--
-- The columns browser_challenge_digest and code_attempts on exomem_invites (migration 0108) are
-- no longer read or written; a later migration drops them once no running build reads them.
SET LOCAL lock_timeout = '5s';

CREATE TABLE exomem_invite_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invite_id uuid NOT NULL REFERENCES exomem_invites (id) ON DELETE CASCADE,
  token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest) = 32),
  browser_challenge_digest bytea NOT NULL CHECK (octet_length(browser_challenge_digest) = 32),
  code_attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The code route finds the newest code of one browser's challenge.
CREATE INDEX exomem_invite_codes_challenge_idx
  ON exomem_invite_codes (browser_challenge_digest, created_at DESC);

-- A start request finds the newest code of one invitation, and the delivery job prunes by expiry.
CREATE INDEX exomem_invite_codes_invite_idx ON exomem_invite_codes (invite_id, created_at DESC);
CREATE INDEX exomem_invite_codes_expires_idx ON exomem_invite_codes (expires_at);

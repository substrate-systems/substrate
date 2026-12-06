-- When the legacy OAuth token endpoint last issued tokens, per app origin.
--
-- The OAuth endpoints moved to /api/evermatter/oauth, and the legacy /api/exomem/oauth endpoints
-- keep serving the connections that discovered them. No token row records the issuer its client
-- discovered, so this table is the evidence that retires the legacy path on an app origin. A live
-- connection must exchange or refresh at its stored token endpoint within the refresh idle window
-- (or present a spent token within the reuse interval), so a legacy token endpoint that issued
-- nothing for the larger of those windows serves no live connection. Only a successful token call
-- counts: revoke answers 200 to anyone (RFC 7009), and any visitor can drive authorize or register.
--
-- One row per app origin. last_seen_at moves at most once an hour, after the response.
SET LOCAL lock_timeout = '5s';

CREATE TABLE exomem_oauth_legacy_token_use (
  app_origin text PRIMARY KEY,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

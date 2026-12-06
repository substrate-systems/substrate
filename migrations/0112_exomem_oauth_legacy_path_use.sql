-- When each legacy OAuth endpoint was last called, per app origin.
--
-- The OAuth endpoints moved to /api/evermatter/oauth, and the legacy /api/exomem/oauth endpoints
-- keep serving the connections that discovered them. No token row records the issuer its client
-- discovered, so this table is the evidence that retires the legacy path: a connection must
-- refresh within the refresh idle window, so a legacy token endpoint that nobody called for one
-- full idle window serves no live connection.
--
-- One row per app origin and route, so the table stays at a handful of rows. last_seen_at moves
-- at most once an hour, so a busy legacy endpoint writes rarely and its readers never wait.
SET LOCAL lock_timeout = '5s';

CREATE TABLE exomem_oauth_legacy_path_use (
  app_origin text NOT NULL,
  route text NOT NULL CHECK (route IN ('authorize', 'token', 'register', 'revoke')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_origin, route)
);

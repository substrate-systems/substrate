-- Connections of a person's source accounts, such as ListenBrainz, to their Evermatter Cloud
-- (change `connect-listenbrainz-on-cloud`, D1 and D2). Home makes a row after one check of the
-- provider's token, and the token is never stored. The second table holds the services that a
-- person turned on in Home, such as Soundiiz, which need no account of theirs.
--
-- Additive: the code before this change neither reads nor writes the tables.

CREATE TABLE exomem_source_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 256 random bits and the only credential of the broker's question about the row. It is stored as
  -- it is, because the gateway passes it on to the person's cell.
  identifier text NOT NULL UNIQUE CHECK (identifier ~ '^[A-Za-z0-9_-]{43}$'),
  -- The person and not the cell, so the row stays right when they move to a new cell.
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('listenbrainz')),
  account text NOT NULL CHECK (account <> '' AND octet_length(account) <= 256),
  -- The name that the person confirmed as this account's earlier one.
  earlier_account text
    CHECK (earlier_account <> account AND earlier_account <> '' AND octet_length(earlier_account) <= 256),
  -- The clock and not the transaction's start: rows of one tenant are written under its row lock,
  -- and the newest one is the last connection.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (ended_at >= created_at)
);

-- At most one connection of a tenant and provider that has not ended.
CREATE UNIQUE INDEX exomem_source_connections_open_idx
  ON exomem_source_connections (tenant_id, provider) WHERE ended_at IS NULL;

-- The last connection, live or ended.
CREATE INDEX exomem_source_connections_last_idx
  ON exomem_source_connections (tenant_id, provider, created_at DESC);

-- A row means that the person turned on sending to this service. Turning it off deletes the row, so
-- no row is off, and everyone starts there.
CREATE TABLE exomem_destination_switches (
  tenant_id uuid NOT NULL REFERENCES exomem_tenants(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('soundiiz')),
  turned_on_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, provider)
);

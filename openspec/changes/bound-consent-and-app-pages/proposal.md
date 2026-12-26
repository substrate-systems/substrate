## Why

An app starts a connection at the authorize route, and every start writes one pending row that lives for ten minutes in a table all networks share. The route limits one address, and an IPv6 address by its /64. The register route also limits the /48 that a network holds. The authorize route should follow the same rule.

## What Changes

- The authorize route also limits an IPv6 caller by its /48, after the /64 limit and before it writes a pending row. The limit keeps one /48 to at most half of the shared pending rows. An IPv4 address keeps its own limit.

## Capabilities

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: authorization requests are limited by network as well as by address.

## Impact

- `src/app/api/exomem/oauth/authorize/route.ts`, `src/lib/exomem-hosted/rate-limit.ts`
- No migration, no new setting

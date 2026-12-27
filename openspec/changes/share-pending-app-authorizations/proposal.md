## Why

An app starts a connection at the authorize route, which writes a pending row for up to ten minutes. The number of pending rows is bounded, and the bound should be shared fairly between networks. A person on a network with few requests should be able to connect an app while other networks have many.

An owner makes an access-log code on the access log page and saves it for use after deletion. While they are signed in, they should also be able to replace it.

## What Changes

- When the pending rows reach their bound, a new start takes the oldest place of the network that holds the most.
- A pending row names its network by a keyed digest, and by no address. The digest is cleared when the request is used, and is otherwise deleted with it.
- The page of an ended request says that the request has ended and lasts up to ten minutes.
- A new access-log code ends the earlier codes for the same log, and the log sessions that they opened. An owner can do this only while they are signed in, so before deletion.
- A signed-in owner reads their log also in a browser that still holds the cookie of an ended log session.

## Capabilities

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: how pending authorizations share their places.
- `exomem-hosted-access`: what a new access-log code does to earlier ones.

## Impact

- `migrations/0124_exomem_oauth_pending_network.sql` (one nullable column)
- `src/lib/exomem-hosted/oauth-store.ts`, `oauth-continuity.ts`, `rate-limit.ts`, `observability.ts`, `src/app/api/exomem/oauth/authorize/route.ts`
- `src/lib/exomem-hosted/cloud-access-log.ts`, `src/app/exomem/access-log/access-log-client.tsx`, `src/app/exomem/_journey/copy.ts`
- No new setting

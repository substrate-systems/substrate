## Why

An app starts a connection at the authorize route. The route limits starts per address, and per /64 for IPv6. The register route also limits the /48 that a network holds. The authorize route should follow the same rule.

An access-log code opens the owner's log without a sign-in for as long as it lasts. The owner makes one on the access log page and saves it. An app has no use for that action.

Every page of the site is a page of its own. No page of the product shows one inside another page, and the response should say so to the browser.

## What Changes

- The authorize route also limits an IPv6 caller by its /48, after the /64 limit and before it writes a pending row. Networks that share a /48 share a limit of 500 starts per fixed 10-minute window. An IPv4 address keeps its own limit.
- Only the owner's browser session issues an access-log code. An app's token gets `403 ACCESS_LOG_BROWSER_REQUIRED`.
- Every page tells the browser not to show it inside another page.

## Capabilities

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: authorization requests are limited by network as well as by address.
- `exomem-hosted-access`: who issues an access-log code, and how a browser may show a page.

## Impact

- `src/app/api/exomem/oauth/authorize/route.ts`, `src/lib/exomem-hosted/rate-limit.ts`
- `src/lib/exomem-hosted/cloud-access-log.ts`, `errors.ts`
- `next.config.ts` (response headers)
- No migration, no new setting

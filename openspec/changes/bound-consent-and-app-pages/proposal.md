## Why

An app starts a connection at the authorize route, and every start writes one pending row that lives for ten minutes in a table all networks share. The route limits one address, and an IPv6 address by its /64. The register route also limits the /48 that a network holds. The authorize route should follow the same rule.

An access-log code opens the owner's log without a sign-in for as long as it lasts. The owner makes one on the access log page and saves it. An app has no use for that action.

Consent, sign-in, Home and the other app pages are pages of their own. No page of the product shows one inside another page, and the response should say so to the browser.

## What Changes

- The authorize route also limits an IPv6 caller by its /48, after the /64 limit and before it writes a pending row. Networks that share a /48 share a limit of 500 starts per fixed 10-minute window. An IPv4 address keeps its own limit.
- Only the owner's browser session issues an access-log code. An app's token gets `403 ACCESS_LOG_BROWSER_REQUIRED`.
- Every app page tells the browser not to show it inside another page, under `/exomem/` and at the product site's root.

## Capabilities

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: authorization requests are limited by network as well as by address.
- `exomem-hosted-access`: who issues an access-log code, and how a browser may show an app page.

## Impact

- `src/app/api/exomem/oauth/authorize/route.ts`, `src/lib/exomem-hosted/rate-limit.ts`
- `src/lib/exomem-hosted/cloud-access-log.ts`, `errors.ts`
- `next.config.ts` (response headers)
- No migration, no new setting

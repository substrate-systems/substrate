## Why

An app starts a connection at the authorize route. The register and authorize routes follow one rule: a limit per IPv4 address or IPv6 /64, and a wider one per IPv6 /48.

The owner makes an access-log code on the access log page and saves it. Only the owner's browser session makes one.

Every page of the site is a page of its own, and its response says so to the browser.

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

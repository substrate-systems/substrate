# Design

## Context

The issuer is `${app origin}/api/exomem/oauth` today. Access tokens, refresh tokens, codes and client registrations are opaque rows that store the resource, never the issuer (move-cloud-to-evermatter-hosts D4). Clients store the token endpoint they discovered, and not every client follows a redirect on a POST. Grants, token families, tokens, service credentials and consent continuations store the scopes `exomem.read` and `exomem.write`, and the gateway checks those names.

## Decisions

### D1. A second path, not a moved one

The Evermatter path gets its own route files, which re-export the legacy route handlers. The legacy routes stay where they are. Each path's metadata names the issuer that its own address derives from (RFC 8414 §3.3), so a client that refetches the legacy document keeps its issuer and endpoints. A rewrite or redirect was rejected: a client may not follow a redirect on a POST, and a rewrite would hide the path the request arrived on from the authorize route's cross-host redirect.

The path stays under `/api/`, because the product site's page mapping never rewrites or redirects an API route.

### D2. Which MCP host names which path

The gateway names the Evermatter path for every issuer except the company origin's. Connections on the company MCP host hold the legacy issuer and retire with that host (move-cloud-to-evermatter-hosts D2), so moving them would add an issuer change for no gain.

The protected-resource metadata has no caller identity, so it cannot name the old issuer to old connections and the new one to new connections. An existing connection on `mcp.evermatter.ai` that discovers again sees the Evermatter issuer. Its client registration, refresh token and grant work at either path, because both paths read one store. A client that keys its stored registration by issuer could register again and ask the person to sign in once. Clients that key by server URL, or that use a client metadata document as their client ID, keep working. While the dynamic-registration lane is off, the metadata names no registration endpoint, so an issuer-keyed client that registered dynamically cannot register again until the lane is on.

Connections that never discover again keep their stored legacy endpoints. Their client keeps showing `/api/exomem/oauth` until the person reconnects; that includes the operator's own connections, which the operator reconnects before a directory submission.

### D3. Scope names: each issuer its own spelling, store legacy

The Evermatter issuer's metadata, token responses and `invalid_scope` message name `evermatter.read` and `evermatter.write`. The legacy issuer keeps naming `exomem.read` and `exomem.write`, so a connection that holds it sees exactly what it saw before. The protected-resource metadata and the bearer challenge of an MCP host use the spelling of the issuer that the host names. The consent page shows the Evermatter names on both paths.

Authorize on either path maps either spelling to one stored form, the legacy names. Storing the legacy names needs no rewrite of grant, family, token, service-credential or continuation rows, and the gateway's scope check stays one comparison. Storing the Evermatter names would need a data migration, or every check to accept both forms, for no change a person sees. A refresh takes no scope parameter, so a family keeps its stored scopes on either path.

A client that takes the Evermatter names from the new resource metadata but keeps its stored legacy endpoints gets the legacy names back from the legacy token endpoint. OAuth treats the response's `scope` as informational, so this is named as a residual risk, not designed around.

### D4. Deploy order and rollback

The web app deploys from `main` on merge, and a gateway image rolls later through the platform chart. That order is required: a gateway that names the Evermatter issuer before the web app serves its metadata breaks discovery. Once this change merges, the next gateway image that rolls, for any reason, carries the issuer change, so it rolls only after the web deploy. Between the two, an existing connection refreshes and answers a tool call, which proves the legacy path unchanged on the new web build.

The gateway roll is the rollback trigger, because it is the first moment any Evermatter host names the new issuer, and the operator can see it. The severity model is which endpoints a connection loses:

- Before the gateway roll, no host names the Evermatter issuer. Both rollbacks are free: roll the gateway back first, then the web app.
- After the gateway roll, a web build without the Evermatter path removes the endpoints that every new connection holds, so those connections must sign in again. The runbook lists it as never allowed.
- After the gateway roll, a gateway rollback only re-advertises the legacy issuer. Every token stays valid on both paths, so only issuer-keyed clients that discover again are affected, as at the roll. It stays allowed.

### D5. The legacy path retires on recorded disuse

A connection that holds the legacy issuer refreshes at its stored legacy token endpoint. Every connection must refresh within the idle window (`EXOMEM_OAUTH_REFRESH_IDLE_DAYS`, 30 days by default) and within its family ceiling, or it must sign in again. So a full idle window without a legacy call proves that no live connection still holds the legacy issuer.

The web app records that call. Table `exomem_oauth_legacy_path_use` keeps one row per app origin and legacy endpoint (authorize, token, register, revoke) with its first and last successful call. A call moves `last_seen_at` at most once an hour, so most calls run one primary-key read and write nothing. A failed write logs a warning and never fails the OAuth call. The Evermatter path records nothing. Operational events go to logs that are not kept long enough to cover an idle window, so they cannot serve as the evidence.

On `evermatter.ai`, the legacy path retires once `last_seen_at` for every legacy endpoint on that origin is older than one full maximum idle window, counted from the gateway roll. The maximum is the largest idle window configured since the roll. The legacy path on the company origin follows move-cloud-to-evermatter-hosts D2 and retires with the company MCP host.

## Risks / Trade-offs

- **An issuer-keyed client signs in once.** D2 names the case. The legacy endpoints stay, so its old refresh token and its old registration keep working if it does not discard them. The coordinator counts the live families on the Evermatter MCP host before merge, and the operator decides on a notice.
- **A scope comparison on a mixed client.** D3 names the case: a client with the new resource metadata and the old endpoints sees the legacy scope names in the token response.
- **Two paths and two scope spellings to operate.** The second path is route files only, and the scope spelling is one map per path. The legacy-use record is one small table that the retirement reads once.

# Design

## Context

The issuer is `${app origin}/api/exomem/oauth` today. Access tokens, refresh tokens, codes and client registrations are opaque rows that store the resource, never the issuer (move-cloud-to-evermatter-hosts D4). Clients store the token endpoint they discovered, and not every client follows a redirect on a POST. Grants, token families, tokens, service credentials and consent continuations store the scopes `exomem.read` and `exomem.write`, and the gateway checks those names.

## Decisions

### D1. A second path, not a moved one

The Evermatter path gets its own route files, which re-export the legacy route handlers. The legacy routes stay where they are. Each path's metadata names the issuer that its own address derives from (RFC 8414 §3.3), so a client that refetches the legacy document keeps its issuer and endpoints. A rewrite or redirect was rejected: a client may not follow a redirect on a POST, and a rewrite would hide the path the request arrived on from the authorize route's cross-host redirect.

The path stays under `/api/`, because the product site's page mapping never rewrites or redirects an API route.

The legacy metadata keeps its own endpoints rather than listing the `/api/evermatter/oauth` endpoints under the legacy issuer: a client that moved that way would get the Evermatter scope names back from a token endpoint whose metadata advertises the legacy names.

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

### D5. The legacy token-use record and the legacy path's end

A connection that holds the legacy issuer exchanges and refreshes at its stored legacy token endpoint. Every connection must refresh within the idle window (`EXOMEM_OAUTH_REFRESH_IDLE_DAYS`, 1 to 90 days, 30 by default) and within its family ceiling, or sign in again. A spent refresh token still counts for the reuse interval (`EXOMEM_OAUTH_REFRESH_REUSE_SECONDS`, up to 30 days). So when the legacy token endpoint issues nothing for the largest idle window or reuse interval in effect for any still-live legacy token, plus one hour for the record's hourly throttle, no live connection still holds the legacy issuer.

Only a successful token call is evidence. Revoke answers `200` to anyone (RFC 7009), and any visitor can drive authorize or register with a public client-metadata-document client, so those calls are not recorded.

The web app records the call in table `exomem_oauth_legacy_token_use`: one row per app origin with its first and last successful legacy token call. Operational events go to logs that are not kept long enough to cover the window, so they cannot serve as the evidence. The Evermatter path records nothing.

Load and latency: the product's load target is 10,000 tenants with about five connectors each (runbook, client capacity). The record adds no latency to the token response: it runs after the response through `after()`, so a slow or failing database never delays tokens whose refresh already rotated, and a failed write only logs a warning. Each legacy token call runs one background statement of two index probes on a one-row-per-origin table. `last_seen_at` moves at most once an hour per origin, so the table takes at most one write an hour per origin, whatever the traffic.

Under the disuse rule, the legacy path on an app origin stops once `last_seen_at` is older than the largest idle window or reuse interval in effect for any still-live legacy token, plus one hour for the record's hourly throttle, and that window has passed since the roll. Retiring means a host gate in the legacy handlers and the legacy metadata route that stops serving the legacy path on that origin. The route files stay, because the company origin still serves them. The company origin serves the legacy path to connections made on the company MCP host and keeps it until that host retires (move-cloud-to-evermatter-hosts D2, not before 2027-11-23).

The rule has no end date. A client that never discovers again keeps the legacy path for as long as it stays active, so the rule may never fire on `evermatter.ai`. Only connections made on `mcp.evermatter.ai` before the gateway roll can hold it there. The operator chooses between two endings (outside this change, in the runbook's "Legacy OAuth path retirement" procedure):

- **Disuse rule alone.** No connection signs in again; the legacy path may serve indefinitely.
- **Dated cutover.** Two weeks after the gateway roll, a host gate stops the legacy path on `evermatter.ai`, behind one setting that reverses it. It costs at most those connections one sign-in, with an optional notice.

The record is the evidence for either ending. This change does not build the host gate and does not choose the ending: the operator chooses it, and the runbook's "Legacy OAuth path retirement" procedure or a follow-up change builds the gate, so this change archives once its production checks pass.

## Risks / Trade-offs

- **An issuer-keyed client signs in once.** D2 names the case. The legacy endpoints stay, so its old refresh token and its old registration keep working if it does not discard them. The coordinator counts the live families on the Evermatter MCP host before merge, and the operator decides on a notice.
- **A scope comparison on a mixed client.** D3 names the case: a client with the new resource metadata and the old endpoints sees the legacy scope names in the token response.
- **Two paths and two scope spellings to operate.** The second path is route files only, and the scope spelling is one map per path. The legacy-use record is one small table, written after the response, that the retirement reads once.

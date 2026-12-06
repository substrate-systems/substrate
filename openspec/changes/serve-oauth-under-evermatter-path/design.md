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

### D3. Scope names: advertise Evermatter, store legacy

Discovery, the bearer challenge, token responses and the `invalid_scope` message name `evermatter.read` and `evermatter.write`. Authorize maps either spelling to one stored form, the legacy names. Storing the legacy names needs no rewrite of grant, family, token, service-credential or continuation rows, and the gateway's scope check stays one comparison. Storing the Evermatter names would need a data migration, or every check to accept both forms, for no change a person sees. A refresh takes no scope parameter, so a family keeps its stored scopes on either path.

### D4. Deploy order and rollback

The web app deploys from `main` on merge, and a gateway image rolls later through the platform chart. That order is required: a gateway that names the Evermatter issuer before the web app serves its metadata breaks discovery. Once this change merges, the next gateway image that rolls, for any reason, carries the issuer change, so it rolls only after the web deploy.

Both rollbacks are free only until the first connection exists under the Evermatter issuer: until then, roll the gateway back first, then the web app. After that, a gateway image or web build without the Evermatter path breaks the issuer that the connection holds, and its client must sign in again. The runbook adds both to its list of rollbacks that are never allowed.

### D5. The legacy path stays

The legacy path is kept indefinitely as compatibility and is never advertised by an Evermatter host. No row records the issuer that a connection discovered, so no count can show that the last connection holding it is gone. Keeping it costs nothing beyond the legacy routes, which hold the handlers that both paths share.

## Risks / Trade-offs

- **An issuer-keyed client signs in once.** D2 names the case. The legacy endpoints stay, so its old refresh token and its old registration keep working if it does not discard them. The operator counts the live families on the Evermatter MCP host before the gateway rolls and decides on a notice.
- **Two paths and two scope spellings to operate.** The second path is route files only, and the scope equivalence is one map; no setting, table or job changes.

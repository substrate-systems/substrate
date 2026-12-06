# Design

## Context

The issuer is `${app origin}/api/exomem/oauth` today. Access tokens, refresh tokens, codes and client registrations are opaque rows that store the resource, never the issuer (move-cloud-to-evermatter-hosts D4). Clients store the token endpoint they discovered, and not every client follows a redirect on a POST.

## Decisions

### D1. A second path, not a moved one

The Evermatter path gets its own route files, which re-export the legacy route handlers. The legacy routes stay where they are. Each path's metadata names the issuer that its own address derives from (RFC 8414 §3.3), so a client that refetches the legacy document keeps its issuer and endpoints. A rewrite or redirect was rejected: a client may not follow a redirect on a POST, and a rewrite would hide the path the request arrived on from the authorize route's cross-host redirect.

The path stays under `/api/`, because the product site's page mapping never rewrites or redirects an API route.

### D2. Which MCP host names which path

The gateway names the Evermatter path for every issuer except the company origin's. Connections on the company MCP host hold the legacy issuer and retire with that host (move-cloud-to-evermatter-hosts D2), so moving them would add an issuer change for no gain.

The protected-resource metadata has no caller identity, so it cannot name the old issuer to old connections and the new one to new connections. An existing connection on `mcp.evermatter.ai` that discovers again sees the Evermatter issuer. Its client registration, refresh token and grant work at either path, because both paths read one store. A client that keys its stored registration by issuer could register again and ask the person to sign in once. Clients that key by server URL, or that use a client metadata document as their client ID, keep working.

### D3. Deploy order

The web app deploys from `main` on merge, and a gateway image rolls later through the platform chart. That order is required: a gateway that names the Evermatter issuer before the web app serves its metadata breaks discovery. A web rollback to a build before this change, while the gateway names the Evermatter issuer, breaks discovery the same way; roll the gateway back first.

## Risks / Trade-offs

- **An issuer-keyed client signs in once.** D2 names the case. The legacy endpoints stay, so its old refresh token and its old registration keep working if it does not discard them.
- **Two paths to operate.** The second path is route files only; no setting, table or job changes.

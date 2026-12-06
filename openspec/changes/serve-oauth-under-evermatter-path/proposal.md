## Why

The OAuth addresses and scope names of the Evermatter Cloud still carry the old product name. A client stores them when it connects: the issuer that discovery names, the authorize, token, register and revoke endpoints, and the scopes it requests. Those values must name Evermatter for every new connection.

This change covers only what a client stores. The follow-up change on branch `feat/web-evermatter-names` renames the rest of the web app's names: the `/api/exomem/access/*` routes, the `exomem_*` cookies (including `exomem_oauth_tx` and `exomem_oauth_form_nonce`), the unsubscribe address and the page links.

## What Changes

- The OAuth endpoints serve under `/api/evermatter/oauth`: authorize, consent completion and decline, token, register and revoke. The web app serves the authorization-server metadata of that issuer at `/.well-known/oauth-authorization-server/api/evermatter/oauth`.
- The protected-resource metadata of `mcp.evermatter.ai` names `https://evermatter.ai/api/evermatter/oauth`. A new connection discovers, registers, signs in and refreshes under that path. The consent page posts to it.
- Each issuer names the scopes in its own spelling. The Evermatter issuer, and an MCP host that names it, advertise `evermatter.read`, `evermatter.write` and `offline_access`. The legacy issuer keeps advertising and answering `exomem.read` and `exomem.write`, so a connection that holds it sees no change. Both issuers accept both spellings and store the legacy names, so no stored grant or token changes and no existing connection consents again. The consent page shows the Evermatter names.
- The legacy path `/api/exomem/oauth` keeps serving every endpoint and its metadata, which keeps naming the legacy issuer. Both paths use one implementation and one store, and tokens never carry the issuer, so every token, refresh token and client registration stays valid on either path.
- The web app records, per app origin, the last time the legacy token endpoint issued tokens (migration `0113`). Only a successful code exchange or refresh counts, and the write runs after the response. On `evermatter.ai`, the legacy path may stop once that record shows no call for the larger of the largest refresh idle window and the largest reuse interval after the gateway roll. Every live connection exchanges or refreshes inside that window, so none still holds the legacy issuer then.
- A client that never discovers again keeps the legacy path for as long as it stays active. The disuse rule may therefore never fire on `evermatter.ai`. The operator decides between the disuse rule alone and a dated cutover (outside this change, in the runbook's "Legacy OAuth path retirement" procedure); the record is the evidence for either.
- The MCP host under the company site keeps naming its legacy issuer. Its connections hold that issuer, and the company origin keeps its legacy path until that host retires (move-cloud-to-evermatter-hosts D2, not before 2027-11-23).
- The `/api/exomem/oauth/authorize/invite` route stays on the legacy path only. It has no caller in the app or the clients; removing it is left to the work that currently changes it.

## Residual risk for existing connections

The protected-resource metadata cannot tell an existing connection from a new one. An existing connection on `mcp.evermatter.ai` that discovers again sees the Evermatter issuer and the Evermatter scope names. Its tokens and registration stay valid on both paths. A client that keys its stored registration by issuer may register again and ask its person to sign in once. While the dynamic-registration lane is off, the Evermatter metadata names no registration endpoint, so such a client can connect again only as a pinned or allowlisted client-metadata-document client. The operator checked this case against the count before merge.

A client that takes the Evermatter scope names from the new metadata but keeps its stored legacy endpoints gets `exomem.read exomem.write` back in the legacy token response. OAuth treats that field as informational, and the stored grant is the same, but a client that compares the granted scopes with the requested ones could ask its person to sign in again.

Existing connections that never discover again, the operator's own included, keep showing `/api/exomem/oauth` in their client's connector settings until they reconnect.

Before merge, the operator reviewed a read-only count of the live token families on `https://mcp.evermatter.ai/mcp` by client mode and decided that the issuer move gets no service notice.

## Capabilities

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: the issuer that discovery names, the scope names per issuer, the legacy issuer that keeps serving and its token-use record, and the issuer that token families bind to.

## Impact

- **Code:** the OAuth paths in `src/lib/exomem/oauth-paths.ts` and the scope names in `src/lib/exomem/oauth-scopes.ts`; routes under `src/app/api/evermatter/oauth/` that re-export the legacy routes; the legacy token-use record in `src/lib/exomem-hosted/oauth-path-use.ts`; the metadata route of each path; the gateway's protected-resource metadata; the consent page.
- **Deploy:** the web app deploys before a gateway image with this change rolls, because the gateway names an issuer that only the new web build serves. Once this merges, the next gateway image that rolls, for any reason, carries the issuer change.
- **Rollback:** the gateway roll is the trigger. Before it, both the web build and the gateway image roll back freely. After it, a web build without the Evermatter path is never allowed, because every connection made since then loses its endpoints and must sign in again. A gateway rollback after it re-advertises the legacy issuer; tokens stay valid on both paths, so only issuer-keyed clients are affected, as at the roll.
- **Data:** migration `0113` adds the table `exomem_oauth_legacy_token_use`. No existing row changes.

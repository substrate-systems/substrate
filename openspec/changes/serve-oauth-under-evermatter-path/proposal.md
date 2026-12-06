## Why

The public OAuth endpoints of the Evermatter Cloud still carry the old product name. A person or an agent client sees it in the issuer that discovery names, in the address of the sign-in request, in the consent form's endpoints and in the scope names. The product name in every public address and scope must be Evermatter.

## What Changes

- The OAuth endpoints serve under `/api/evermatter/oauth`: authorize, consent completion and decline, token, register and revoke. The web app serves the authorization-server metadata of that issuer at `/.well-known/oauth-authorization-server/api/evermatter/oauth`.
- The protected-resource metadata of `mcp.evermatter.ai` names `https://evermatter.ai/api/evermatter/oauth`. A new connection discovers, registers, signs in and refreshes under that path. The consent page posts to it.
- Discovery, the bearer challenge and token responses name the scopes `evermatter.read`, `evermatter.write` and `offline_access`. The server accepts the legacy `exomem.read` and `exomem.write` as equivalents. Grants and tokens keep storing the legacy names, so no stored row changes and no connection consents again.
- The legacy path `/api/exomem/oauth` keeps serving every endpoint and its metadata, which keeps naming the legacy issuer. Both paths use one implementation and one store, and tokens never carry the issuer, so every token, refresh token and client registration stays valid on either path. The legacy path stays as compatibility with no retirement date, and no Evermatter host advertises it.
- The MCP host under the company site keeps naming its legacy issuer. Its connections hold that issuer, and the host retires with them.

## Residual risk for existing connections

The protected-resource metadata cannot tell an existing connection from a new one. An existing connection on `mcp.evermatter.ai` that discovers again sees the Evermatter issuer. Its tokens and registration stay valid on both paths. A client that keys its stored registration by issuer may register again and ask its person to sign in once. While the dynamic-registration lane is off, the Evermatter metadata names no registration endpoint, so such a client can connect again only as a pinned or allowlisted client-metadata-document client.

Existing connections that never discover again, the operator's own included, keep showing `/api/exomem/oauth` in their client's connector settings until they reconnect.

Before the gateway rolls, the operator counts the live token families on `https://mcp.evermatter.ai/mcp` by client kind and decides from that count whether those people get a notice.

## Capabilities

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: the issuer that discovery names, the scope names, the legacy issuer that keeps serving, and the issuer that token families bind to.

## Impact

- **Code:** the OAuth paths in `src/lib/exomem/oauth-paths.ts` and the scope names in `src/lib/exomem/oauth-scopes.ts`; routes under `src/app/api/evermatter/oauth/` that re-export the legacy routes; the metadata route of each path; the gateway's protected-resource metadata; the consent page.
- **Deploy:** the web app deploys before a gateway image with this change rolls, because the gateway names an issuer that only the new web build serves. Once this merges, the next gateway image that rolls, for any reason, carries the issuer change.
- **Rollback:** free only until the first connection exists under the Evermatter issuer. After that, neither the gateway image nor the web build may roll back to one without the Evermatter path.
- **Data:** none.

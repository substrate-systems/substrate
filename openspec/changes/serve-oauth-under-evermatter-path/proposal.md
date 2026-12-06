## Why

The public OAuth endpoints of the Evermatter Cloud still carry the old product name. A person or an agent client sees it in the issuer that discovery names, in the address of the sign-in request, and in the consent form's endpoints. The product name in every public address must be Evermatter.

## What Changes

- The OAuth endpoints serve under `/api/evermatter/oauth`: authorize, consent completion and decline, token, register and revoke. The web app serves the authorization-server metadata of that issuer at `/.well-known/oauth-authorization-server/api/evermatter/oauth`.
- The protected-resource metadata of `mcp.evermatter.ai` names `https://evermatter.ai/api/evermatter/oauth`. A new connection discovers, registers, signs in and refreshes under that path. The consent page posts to it.
- The legacy path `/api/exomem/oauth` keeps serving every endpoint and its metadata, which keeps naming the legacy issuer. Both paths use one implementation and one store, and tokens never carry the issuer, so every token, refresh token and client registration stays valid on either path.
- The MCP host under the company site keeps naming its legacy issuer. Its connections hold that issuer, and the host retires with them.

## Capabilities

### Modified Capabilities

- `exomem-hosted-mcp-oauth`: the issuer that discovery names, and the legacy issuer that keeps serving.

## Impact

- **Code:** the OAuth paths in `src/lib/exomem/oauth-paths.ts`; routes under `src/app/api/evermatter/oauth/` that re-export the legacy routes; the metadata route of each path; the gateway's protected-resource metadata; the consent page.
- **Deploy:** the web app deploys before a gateway image with this change rolls, because the gateway names an issuer that only the new web build serves.
- **Data:** none.

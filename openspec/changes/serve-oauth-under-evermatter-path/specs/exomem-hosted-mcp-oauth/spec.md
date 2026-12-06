## MODIFIED Requirements

### Requirement: Public MCP Is A Standards-Compatible Protected Resource

The Exomem Cloud MCP resource SHALL be a Streamable HTTP endpoint at the configured Cloud MCP URL, protected by OAuth. The gateway SHALL serve RFC 9728 protected-resource metadata at `/.well-known/oauth-protected-resource` followed by the MCP path, naming the Exomem authorization server, header bearer delivery and the supported scopes. The web application SHALL serve RFC 8414 authorization server metadata for the issuer `<app origin>/api/evermatter/oauth`. A protected request MUST carry its access token in the `Authorization` header; a token in a URL, cookie, MCP argument or session field grants no authority.

#### Scenario: Unauthenticated client discovers authorization

- **WHEN** a client calls the MCP resource without a valid access token
- **THEN** it receives an HTTP `401` whose `WWW-Authenticate: Bearer` challenge names the resource's metadata document and the scopes to request
- **AND** the metadata identifies the Exomem authorization server and the exact resource without revealing account or tenant state

#### Scenario: A new client discovers the Evermatter issuer

- **WHEN** a client fetches the protected-resource metadata of `https://mcp.evermatter.ai/mcp`
- **THEN** it names `https://evermatter.ai/api/evermatter/oauth`
- **AND** the metadata at `https://evermatter.ai/.well-known/oauth-authorization-server/api/evermatter/oauth` names that issuer and endpoints under it

#### Scenario: MCP session state carries no authority

- **WHEN** an authorized client initializes, lists tools, or reuses or replaces an `mcp-session-id`
- **THEN** the gateway relays the request to the cell that the token's principal owns
- **AND** the session identifier cannot change the tenant or the cell

#### Scenario: Bearer token is placed in a prohibited location

- **WHEN** a caller supplies a token in a query string, cookie, tool argument, or MCP session field instead of the Authorization header
- **THEN** that value grants no authority, and the gateway authenticates to the cell only with its own derived cell bearer

## ADDED Requirements

### Requirement: The Legacy OAuth Issuer Keeps Serving

The web application SHALL keep serving the legacy issuer `<app origin>/api/exomem/oauth`: its metadata and its authorize, consent, token, register and revoke endpoints. Both issuers SHALL use one store, so a token, refresh token or client registration issued under either issuer is valid under both. The protected-resource metadata of an MCP host under the company site SHALL keep naming the company origin's legacy issuer.

#### Scenario: A connection keeps the legacy issuer's endpoints

- **WHEN** a client that discovered `https://evermatter.ai/api/exomem/oauth` refreshes, registers or revokes at its stored legacy endpoint, or refetches the legacy metadata
- **THEN** the endpoint answers as before, and the legacy metadata names the legacy issuer
- **AND** a refresh token issued under one path rotates under the other path in the same family

#### Scenario: The company MCP host keeps its issuer

- **WHEN** a client fetches the protected-resource metadata of the MCP host under the company site
- **THEN** it names `https://substratesystems.io/api/exomem/oauth`

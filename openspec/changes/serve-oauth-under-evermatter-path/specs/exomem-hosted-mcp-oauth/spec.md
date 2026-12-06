## MODIFIED Requirements

### Requirement: Public MCP Is A Standards-Compatible Protected Resource

The Exomem Cloud MCP resource SHALL be a Streamable HTTP endpoint at the configured Cloud MCP URL, protected by OAuth. The gateway SHALL serve RFC 9728 protected-resource metadata at `/.well-known/oauth-protected-resource` followed by the MCP path, naming the Evermatter authorization server, header bearer delivery and its scopes. The web application SHALL serve RFC 8414 authorization server metadata for the issuer `<app origin>/api/evermatter/oauth`. A protected request MUST carry its access token in the `Authorization` header; a token in a URL, cookie, MCP argument or session field grants no authority.

#### Scenario: Unauthenticated client discovers authorization

- **WHEN** a client calls the MCP resource without a valid access token
- **THEN** it receives an HTTP `401` whose `WWW-Authenticate: Bearer` challenge names the resource's metadata document and the scopes to request
- **AND** the metadata identifies the Evermatter authorization server and the exact resource without revealing account or tenant state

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

### Requirement: OAuth Authorization Is Client-Bound And Exomem-Owned

The authorization server SHALL implement the authorization code grant with PKCE S256, exact redirect URI binding apart from the RFC 8252 loopback port rule, short-lived single-use codes, CSRF-safe browser state, resource-indicator binding to an accepted Cloud MCP resource, and explicit read and write scopes. A Cloud grant SHALL carry both the read and the write scope. Each issuer SHALL advertise them in its own spelling, as "Scopes Carry The Evermatter Names" states, and SHALL accept both spellings and store `exomem.read` and `exomem.write`. A request that omits the scope receives both, and a request for only one is refused with `invalid_scope`. Clients SHALL be admitted only through an operator registration or a validated Client ID Metadata Document from an operator-allowlisted host. While the operator enables the generic client lane, the server SHALL also admit dynamic registration and a validated Client ID Metadata Document from any HTTPS host; otherwise it SHALL refuse both. Admission SHALL confer no authority over a tenant: an admitted client reaches one only where an unspent invite or an existing ownership entitles the signed-in identity. Client resolution, authorization, consent, owner attachment, invite admission, code exchange, access lookup and refresh SHALL all apply one admission rule, so that no stage admits a client that another stage refuses. The server MUST NOT accept or pass through another provider's access token as an Exomem credential.

#### Scenario: Approved public client authorizes correctly

- **WHEN** an approved client presents an exact registered redirect, an accepted resource, both scopes or no scope, a state value and an S256 PKCE challenge
- **THEN** the server begins one short-lived Exomem authorization transaction bound to those values

#### Scenario: Authorization code is intercepted or replayed

- **WHEN** a code is exchanged with a wrong client, redirect, resource, verifier, after expiry, or after prior use
- **THEN** token issuance fails without revealing identity, invite, tenant, or grant state

#### Scenario: Client metadata is unsafe or unapproved

- **WHEN** metadata resolution targets a private/non-HTTPS address, exceeds fetch bounds, redirects outside policy, mismatches its URL client ID, declares an unapproved redirect, or uses a disabled registration mechanism
- **THEN** authorization fails before user, entitlement, tenant, token, or infrastructure state is created

#### Scenario: Client is served by a host outside the allowlist

- **WHEN** an unknown client presents an HTTPS Client ID Metadata Document URL whose host is not on the operator allowlist, while the generic client lane is disabled
- **THEN** authorization fails without registering a client, fetching that host's metadata, or disclosing whether any other client is admitted

#### Scenario: Upstream identity service is unavailable after authorization

- **WHEN** an already-authorized client refreshes or calls MCP while the email or upstream login provider is unavailable
- **THEN** Exomem-owned token and policy state remains authoritative
- **AND** no new upstream provider token is minted for that client request

### Requirement: Token Families Provide Durable Revocable Continuity

The authorization server SHALL issue high-entropy opaque authorization codes, short-lived access tokens, and, only when the client requests `offline_access`, one-time rotating refresh tokens, while storing only their digests. Every token MUST be bound to the Evermatter authorization server, under either of its issuer paths, and to the exact MCP resource audience, client, identity, grant, scopes, and token family. Access tokens SHALL expire one hour after issuance, and the token endpoint MUST report that lifetime as `expires_in`. Access checks SHALL enforce current grant, entitlement, tenant, and explicit account/lifecycle policy; transient cell readiness MUST NOT revoke or prevent an otherwise valid ordinary refresh. Forwarding a call SHALL separately require the tenant's cell to be running or read-only. Refresh tokens SHALL slide: each rotation renews a configurable idle window, bounded by a configurable absolute family ceiling and any reviewer credential expiry. All three limits are operator configuration with secure maximums. An unset value uses the default; a value that is not a whole number in range MUST log a warning and use the default for the idle window and the family ceiling, and 0 for the reuse interval; a value above the maximum MUST log a warning and use the maximum. A spent refresh token presented again by its own client within a bounded, configurable reuse interval (seven days by default, at most thirty) SHALL receive a fresh pair in the same family without revoking it, while the family and grant are unrevoked and the family is unexpired. The client identifier is public and does not authenticate the presenter, so each such reuse starts an independent chain that only a family or grant revocation ends. One spent token SHALL mint at most sixty-four children — the one its spend created plus at most sixty-three reuses — after which presentations are refused while the family stays live; this is a loop guard for a stuck client, not a theft bound, since only family or grant revocation ends what a stolen token starts. A spent token inside the reuse interval SHALL count as live for the refetch of a self-registering client's lapsed metadata, under the same client, family and grant checks. A spent token presented after the reuse interval MUST be refused without revoking the family, and the refusal MUST be logged distinctly with the token's age since its spend; raw credentials MUST NOT be logged or persisted, and no earlier replacement token is recoverable.

#### Scenario: Client restarts after initial login

- **WHEN** a valid refresh token is used after the client or conversation restarts
- **THEN** the server atomically rotates it and returns a new one-hour access token plus replacement refresh token
- **AND** the user is not asked to log in again during the configured valid family lifetime

#### Scenario: Active client stays signed in until the family ceiling

- **WHEN** a client refreshes at least once within each idle window
- **THEN** each replacement refresh token expires one idle window after it is issued
- **AND** no refresh token expires later than the family ceiling, after which the client must authorize again

#### Scenario: Idle client must authorize again

- **WHEN** a client presents a refresh token after its idle window has passed
- **THEN** the refresh fails and the user authorizes the client again

#### Scenario: Same client retries a spent refresh token inside the reuse interval

- **WHEN** a client presents a refresh token that was spent less than the reuse interval ago — days after the spend, not only seconds — because a reply was lost or a parallel session shared the credential
- **THEN** the server returns a fresh access token plus refresh token in the same family
- **AND** the family and grant remain unrevoked, and the same admission checks apply as for a first rotation

#### Scenario: Each reuse starts a bounded chain

- **WHEN** one spent refresh token is presented more than once inside the reuse interval
- **THEN** each presentation returns its own pair, and each pair's refresh token rotates and slides independently up to the family ceiling
- **AND** the spent token mints at most sixty-four children in total; once the guard is reached, further presentations are refused, and only revoking the family or grant ends the existing chains
- **AND** every reuse is logged with its family

#### Scenario: Two simultaneous presentations of one refresh token

- **WHEN** one client presents the same refresh token twice at the same moment
- **THEN** both calls return working tokens and the family is not revoked

#### Scenario: Reuse interval is turned off

- **WHEN** the reuse interval is configured as zero, or as a value that is not a whole number in range
- **THEN** any presentation of a spent refresh token is refused without revoking the family

#### Scenario: Stale presentation after the reuse interval

- **WHEN** a consumed refresh token is presented after the reuse interval has passed
- **THEN** the presentation is refused with `invalid_grant` and the refusal is logged with the token's age since its spend
- **AND** the token family is NOT revoked, and the family's other live tokens keep working

#### Scenario: Spent refresh token is presented by another client

- **WHEN** a client other than the token's own presents a consumed refresh token
- **THEN** the server returns no tokens and creates no token or grant row

#### Scenario: One client family is revoked

- **WHEN** the user or operator revokes one Claude or OpenAI client authorization
- **THEN** that family's access and refresh tokens fail centrally
- **AND** a separately authorized client family remains usable unless account-wide policy also denies it

#### Scenario: Access token has wrong audience or scope

- **WHEN** a valid-looking token was not issued for an accepted Exomem Cloud MCP resource, or lacks the read or the write scope, under either scope name
- **THEN** the gateway answers `401` for the wrong resource and `403` `INSUFFICIENT_SCOPE` for a missing scope, before any cell contact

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

### Requirement: Scopes Carry The Evermatter Names

Each issuer SHALL name the scopes in its own spelling: `evermatter.read` and `evermatter.write` for the Evermatter issuer, `exomem.read` and `exomem.write` for the legacy issuer. The spelling covers the issuer's metadata, token responses and `invalid_scope` refusals, and an MCP host's protected-resource metadata and bearer challenge. Either issuer SHALL accept both spellings and store the legacy one, so an existing grant or token family keeps working without new consent.

#### Scenario: A new client requests the Evermatter scopes

- **WHEN** a client requests `evermatter.read evermatter.write offline_access` from the Evermatter issuer
- **THEN** consent lists the read and the write permission under the Evermatter names, and the token response names `evermatter.read evermatter.write`

#### Scenario: An existing connection keeps the legacy spelling

- **WHEN** a client authorizes or refreshes at the legacy issuer with `exomem.read exomem.write`
- **THEN** the server grants the same stored scopes, and the token response names `exomem.read exomem.write`
- **AND** the connection's existing grant and token family keep working

#### Scenario: A client requests only one scope

- **WHEN** a client requests only the read or only the write scope, under either name
- **THEN** the server refuses with `invalid_scope`, naming the read and the write scope in the spelling of the issuer it called

### Requirement: The Legacy Token Endpoint Records Its Use

The application SHALL record, per app origin, the last time the legacy token endpoint issued tokens, after the response. Only a successful code exchange or refresh SHALL count. The record SHALL add no latency to the token response, and a failed write SHALL NOT fail it. When the legacy issuer stops serving on an app origin, a host check SHALL stop it there, and the route files SHALL stay while another app origin serves it.

#### Scenario: A live legacy connection refreshes

- **WHEN** a client exchanges a code or refreshes at the legacy token endpoint of an app origin
- **THEN** the record shows a call on that origin within the last hour

#### Scenario: Calls any visitor can make are not evidence

- **WHEN** a legacy authorize, register or revoke call succeeds, or a call arrives on the Evermatter path
- **THEN** the record does not change

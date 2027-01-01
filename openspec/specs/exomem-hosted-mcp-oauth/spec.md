# exomem-hosted-mcp-oauth Specification

## Purpose

Define the Exomem Cloud MCP resource as an OAuth-protected resource, the Exomem authorization server, invite-based first login, durable revocable token families, fail-closed revocation, and the owner's notice when Substrate signs an app out.

## Requirements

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

### Requirement: Login Reuses Invite And Magic-Link Identity Without Setup

An OAuth authorization transaction SHALL resume through the email-bound invite redemption or the non-enumerating sign-in link, and SHALL derive identity and tenant only from server state. A first authorization with a complimentary invite MUST run as one transaction under the Cloud capacity lock: check free Cloud capacity, consume the invite, resolve or create the identity, tenant, entitlement and one Cloud cell row, create the browser session recorded as `redeemed_session_id`, create the client grant and issue a one-time code. A paid invite SHALL be admitted with the same tenant, cell row and session but without a grant or code, and the consent page SHALL continue at checkout. An owner who already has a connectable tenant SHALL attach the new client grant to that tenant.

#### Scenario: New invitee authorizes from an app

- **WHEN** an invite-bound user completes the invite step during a client authorization with a complimentary invite and Cloud capacity is free
- **THEN** the transaction creates or resolves exactly one identity, browser session, tenant, entitlement, running cell row, client grant, and one-time authorization code
- **AND** the user reaches the app without another setup page

#### Scenario: New invitee holds a paid invite

- **WHEN** the invite-bound user completes the invite step with a paid invite
- **THEN** the transaction creates the tenant, an entitlement awaiting checkout, a stopped cell row and the browser session without a grant or code
- **AND** the consent page continues at checkout

#### Scenario: Existing entitled owner authorizes another client

- **WHEN** an identity that already owns a connectable Exomem tenant authorizes another admitted client
- **THEN** the new client grant binds to the existing tenant
- **AND** no invite, tenant, entitlement, or cell row is created or consumed

#### Scenario: User is not eligible

- **WHEN** the signed-in identity has no unspent invite and no connectable tenant
- **THEN** authorization does not complete
- **AND** no tenant, entitlement, OAuth grant, or cell row is created

#### Scenario: Invite is expired or replayed

- **WHEN** an expired, revoked, malformed, email-mismatched, or consumed invite is presented during OAuth authorization
- **THEN** admission refuses it with the same privacy-preserving answer as every other invalid invite
- **AND** the OAuth transaction cannot override the invite email or select a tenant

#### Scenario: Capacity is exhausted

- **WHEN** a first eligible authorization finds no free Cloud capacity
- **THEN** authorization returns the retryable `HOSTED_ADMISSION_CLOSED` outcome
- **AND** the invite remains usable and no tenant, entitlement, client grant, or cell row is created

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

### Requirement: Revocation Suspension And Deletion Fail Closed

Token use and refresh SHALL enforce the current grant, token family, account block and tenant state. Revoking a family SHALL end its access and refresh tokens. Revoking an account SHALL block it and end all its families. Deleting a tenant's cell SHALL revoke the tenant's grants, families and access tokens in the same transaction. A stopped cell SHALL refuse calls, and no request SHALL fall back to another tenant.

#### Scenario: Client authorization is revoked

- **WHEN** the owner disconnects an app, the client revokes its own token, or an operator revokes the family
- **THEN** its current access token and every refresh descendant fail on subsequent use
- **AND** no call reaches the cell

#### Scenario: Tenant is suspended

- **WHEN** a manual suspension or a revoked complimentary entitlement denies the tenant
- **THEN** its cell's desired state becomes `stopped` and the gateway answers `503` `CELL_NOT_READY` without contacting any cell

#### Scenario: Tenant is deleted

- **WHEN** the tenant enters deletion or its cell row is deleted
- **THEN** token use and refresh fail for that tenant
- **AND** no previous, default, or neighboring tenant is selected

### Requirement: OAuth And Gateway Telemetry Is Content-Free

OAuth and gateway logs SHALL carry only opaque identifiers, stage names, digests, timings, counts and stable codes. They MUST NOT carry OAuth secrets, codes or tokens, invite values, PKCE verifiers, raw redirect URIs, MCP arguments, memory content, cell credentials or provider credentials.

#### Scenario: Sensitive sentinel reaches an OAuth failure path

- **WHEN** authorization input or a resolver error contains a sensitive sentinel value
- **THEN** the response and the logged event carry only stable codes, stage names and digests
- **AND** the sentinel appears in neither

### Requirement: The owner is emailed when Substrate ends an app's sign-in

When the last live token family under an owner's grant ends without the
owner's action and the grant was used within the last 14 days, the system
SHALL email the owner once, naming the app by its Home display name, the day
access ended and how to reconnect. Detection SHALL run in the scheduled
OAuth sweep; each ended family SHALL notify at most once and at most one
email SHALL send per grant per 24 h.

#### Scenario: An idle lapse ends the family, not its row's expiry

- **WHEN** a family's last unconsumed refresh token expires while its row
  stays unrevoked and unexpired
- **THEN** the family is no longer live and its ending is eligible for notice

#### Scenario: A family without refresh produces no notice

- **WHEN** a family issued without refresh tokens loses its last unrevoked
  access token, or is itself revoked
- **THEN** it is not an ending for notice purposes and no email is enqueued —
  its liveness on Home still follows its access tokens

#### Scenario: A system revocation signs the app out

- **WHEN** a recently used grant's last live family is revoked by an
  operator, or carries the retired `refresh_replayed` reason
- **THEN** the sweep enqueues exactly one email to the owner naming the app
  and the day it signed out

#### Scenario: Repeated sweeps stay idempotent

- **WHEN** the same ended family is seen by a second sweep or a concurrent one
- **THEN** no further marker or email is produced for it

#### Scenario: Owner disconnect sends nothing

- **WHEN** the owner disconnects the app, or its account, cell or lifecycle
  takes the grant with it
- **THEN** no sign-out email is enqueued for that grant

#### Scenario: Quiet app sends nothing

- **WHEN** a grant's last family ends but its last recorded use is older than
  14 days
- **THEN** no email is enqueued for it

#### Scenario: A queued email is re-checked before it sends

- **WHEN** the owner disconnected or the app reconnected after the email was
  enqueued, or the account is gone
- **THEN** the email is cancelled without sending

#### Scenario: A name the app gave itself is marked as its own claim

- **WHEN** the app's display name came from its own client metadata
- **THEN** the email marks the name as the app's own claim, as Home does

### Requirement: CIMD Clients Are Admitted By Trusted Host Rather Than Pinned Digest

A client admitted by Client ID Metadata Document SHALL be eligible on the strength of the host that serves its document. The allowlist of admitted hosts, keyed by host and platform, SHALL be server state that the shared admission rule reads itself, so that every admission decision evaluates one identical predicate. Admission SHALL also require an enabled client row and validated, unexpired metadata whose time to live lies between five minutes and seven days. Admission SHALL read no client artifact, certification or cohort state. Pinned registrations SHALL remain eligible without metadata or host checks.

While the generic client lane is enabled, the shared admission rule SHALL also admit a CIMD client whose host and platform are not on the allowlist. Such a lane-admitted client SHALL carry no platform and no platform configuration digest. Disabling the lane SHALL stop every lane-admitted client at every stage. An allowlisted CIMD client SHALL stay admitted while the lane is in either state.

#### Scenario: A previously unseen connector on an admitted host authorizes

- **WHEN** a client that was never registered identifies by a valid metadata document served from an allowlisted host
- **THEN** the authorization endpoint registers it, and authorization proceeds in the same request

#### Scenario: A connector on an unlisted host authorizes while the lane is enabled

- **WHEN** a client that was never registered identifies by a valid metadata document served from an HTTPS host outside the allowlist, while the generic client lane is enabled
- **THEN** the authorization endpoint registers it with no platform, the shared admission rule admits it through the lane, and authorization proceeds in the same request

#### Scenario: Two distinct connectors from the same admitted host both authorize

- **WHEN** two clients present different metadata document URLs from the same allowlisted host
- **THEN** both are registered and admitted independently, each in its own client slot
- **AND** neither displaces, disables, or rewrites the other's registration

#### Scenario: Cached client metadata has expired

- **WHEN** an allowlisted-host client authorizes after its stored metadata time to live has elapsed
- **THEN** admission refuses the stored row, and the authorization endpoint re-fetches and revalidates the document before it admits the client
- **AND** an invalid or unreachable document leaves the client refused

#### Scenario: No certified artifact exists for the platform

- **WHEN** an allowlisted-host client authorizes
- **THEN** admission depends only on the client row, its metadata and its host, and reads no artifact, certification or cohort
- **AND** forwarding a call still requires the tenant's cell to be running or read-only

#### Scenario: Host authority is withdrawn before first-invite commit

- **WHEN** an authorization continuation was resolved while its host was allowlisted, and the host leaves the allowlist before the first-invite transaction commits, while the generic client lane is disabled
- **THEN** the transaction rechecks the client and its host under a key-share lock and refuses admission
- **AND** it does not consume the invite or create a tenant, entitlement, grant or cell row

#### Scenario: Lane is withdrawn after a lane-admitted client connected

- **WHEN** an operator disables the generic client lane while a lane-admitted CIMD client holds live grants
- **THEN** that client stops being admitted at authorization, consent, token exchange, refresh and the MCP lookup, without any per-client action
- **AND** allowlisted CIMD and pinned clients are unaffected

### Requirement: First Authorization Registers An Allowlisted CIMD Client

The authorization endpoint SHALL register an unknown CIMD client on its first authorization attempt when the presented `client_id` is an HTTPS URL without credentials or a fragment whose host is on the admitted-host allowlist. The endpoint SHALL look the host up before any metadata fetch and, while the generic client lane is disabled, SHALL refuse an unlisted host without a fetch. Registration SHALL fetch and validate the document through the same path as operator registration, and SHALL store the client with its document digest, fetch time, time to live, host and platform. Registration SHALL rewrite only client rows that this path created.

While the generic client lane is enabled, the endpoint SHALL also register a client whose host is not on the allowlist. That registration SHALL store the serving host, no platform and no platform configuration digest, and SHALL take its slot in the generic partition. The statement that writes the row SHALL recheck the lane, so that a lane disabled after the host lookup leaves no row.

Because this is an unauthenticated write path, it SHALL be rate limited per client address, it MUST NOT create, modify, or disclose user, tenant, entitlement, invite, or grant state, and every refusal SHALL be indistinguishable from an unknown client.

#### Scenario: Unknown connector on an admitted host authorizes for the first time

- **WHEN** an unrecognized `client_id` is an HTTPS URL on an allowlisted host and its metadata document validates
- **THEN** exactly one client row is created with CIMD admission, the allowlist's platform, and the document's digest, fetch time and time to live
- **AND** the authorization request continues without a second round trip from the client

#### Scenario: Unknown connector on an unlisted host authorizes while the lane is enabled

- **WHEN** an unrecognized `client_id` is an HTTPS URL on a host outside the allowlist, the generic client lane is enabled, and its metadata document validates
- **THEN** exactly one client row is created with CIMD admission, the serving host, no platform and no platform configuration digest
- **AND** the row takes a slot in the generic partition

#### Scenario: Unknown connector on an unlisted host authorizes while the lane is disabled

- **WHEN** an unrecognized `client_id` is an HTTPS URL on a host outside the allowlist and the generic client lane is disabled
- **THEN** no metadata fetch is attempted, no client row is created, and the response is indistinguishable from an unknown client

#### Scenario: Registration is attempted repeatedly from one address

- **WHEN** registration attempts from a single client address exceed the auto-registration rate limit
- **THEN** further attempts are refused without registering a client or revealing which hosts are admitted

#### Scenario: Metadata fetch targets an unsafe address

- **WHEN** an allowlisted host's name resolves to a private or loopback address, or the fetch exceeds its time, header or body bounds
- **THEN** registration fails before any client row is created

#### Scenario: A registered client's document later changes

- **WHEN** a registered client's metadata time to live lapses and its host now serves a changed document
- **THEN** the next authorization, or the next refresh of a live refresh token, re-fetches and revalidates the document and replaces the stored digest, redirects and time to live
- **AND** admission fails closed if the new document is invalid

### Requirement: A Native CIMD Client May Redirect To Loopback

A self-registering CIMD client's metadata document SHALL be admitted only when it lists at least one redirect and every redirect is either HTTPS on the host that served the document or an `http` loopback redirect (`localhost`, `127.0.0.1` or `[::1]`) without credentials or a fragment. Any other redirect SHALL refuse registration and write no row.

Redirect binding at authorization SHALL stay exact, with one exception required by RFC 8252 §7.3: a loopback redirect registered without a port SHALL match a requested redirect with the same scheme, host, path and query on any port. A loopback redirect registered with a port SHALL still match only that port, and `localhost`, `127.0.0.1` and `[::1]` SHALL remain distinct hosts. Every authorization request SHALL still carry a PKCE S256 challenge.

#### Scenario: Claude Code registers from its metadata document

- **WHEN** an admitted host serves a document listing `http://localhost/callback` and `http://127.0.0.1/callback`
- **THEN** the client registers, and an authorization request redirecting to `http://localhost:<any port>/callback` passes redirect validation

#### Scenario: A document lists a cleartext non-loopback redirect

- **WHEN** a document lists an `http` redirect to any host other than a loopback address, alone or beside loopback redirects
- **THEN** registration fails and no client row is created

#### Scenario: A loopback redirect differs in more than its port

- **WHEN** a requested loopback redirect differs from every registered loopback redirect in host, path or query, or uses https
- **THEN** redirect validation refuses it

#### Scenario: A pinned loopback redirect keeps its port

- **WHEN** a client registered `http://127.0.0.1:47831/callback` and a request names another port
- **THEN** redirect validation refuses it

### Requirement: Auto-Registered Clients Cannot Exhaust Operator Client Capacity

The bound on stored OAuth clients SHALL be partitioned so that clients created by unauthenticated first-authorization registration are counted separately from operator-managed clients. A retired client SHALL hold no slot, and re-registering a live client SHALL need no new slot in its own partition. Lane-admitted CIMD clients SHALL count in the generic partition with dynamic registrations, apart from allowlisted CIMD clients. Exhausting the auto-registration or the generic partition MUST NOT prevent an operator from registering or updating a client, and MUST NOT disable, evict, or rewrite any existing operator-managed client.

#### Scenario: Auto-registration partition is full

- **WHEN** the number of allowlisted auto-registered CIMD clients reaches its bound and a new unknown client authorizes on such a host
- **THEN** registration is refused, and the response is indistinguishable from an unknown client
- **AND** operator client registration and every already-admitted client continue to work

#### Scenario: Generic partition is full of lane-admitted CIMD clients

- **WHEN** lane-admitted CIMD clients and dynamic registrations together reach the generic bound, and a new dynamic registration or an unknown client on a host outside the allowlist arrives
- **THEN** registration is refused
- **AND** allowlisted CIMD registration, operator registration and every already-admitted client continue to work

#### Scenario: Operator registers a client while auto-registrations exist

- **WHEN** an operator registers or updates a client while auto-registered clients are stored
- **THEN** the operation succeeds on its own partition's bound, independent of how many auto-registered clients exist

#### Scenario: Re-registration moves a client to another partition
- **WHEN** a live auto-registered client re-registers into a different partition, such as an allowlisted client whose host was delisted while the generic lane is enabled
- **THEN** the server SHALL admit it only when the target partition has a free slot

### Requirement: A client population slot is reclaimable

The client population bound SHALL count only clients that have not been retired, in each
of its three partitions: operator-registered, auto-registered CIMD, and generic. A
first-party client SHALL take no slot and SHALL never be retired. A client that can never
be admitted again SHALL become retired, and retirement SHALL preserve the client record
rather than deleting it, so that a client's provenance — in particular whether it ever
carried reviewer bootstrap history — remains checkable after its slot is returned. A
retired client SHALL never be enabled.

Retirement SHALL be refused for any client that holds a grant that is not revoked, an
unexpired authorization code, access token or refresh token, or an authorization in
progress. The refusal SHALL be a query of that state, not a judgement of the client's age.

An auto-registered CIMD client that has held a grant SHALL be retired once it is disabled
and its metadata has been expired for the configured lapsed connector grace period. One that
has never held a grant SHALL be retired once it is disabled and its last registration is
older than the configured idle client grace period. A generic client SHALL be disabled and
retired once it has held none of the authority above for the idle client grace period,
measured from its registration and from the last creation, renewal or revocation of any of
its grants.

Each partition's bound SHALL be stored as data that an operator changes without a schema
migration, and a partition without a stored bound SHALL admit no new client.

The token endpoint SHALL answer `invalid_client` for a client identifier that names no
client, or names a retired one, and SHALL answer both cases alike.

When a refresh needs an auto-registered client's lapsed metadata, the token endpoint SHALL
fetch the metadata document again with the same checks as at authorization, only for a live
refresh token of that client. If the fetch or a check fails, the token endpoint SHALL answer
a retryable server error, not `invalid_grant`, and SHALL leave the refresh token unspent.
After a bounded number of failed fetches for one client identifier within a window, the
token endpoint SHALL give such refreshes the same answer without a fetch until the window
ends. A successful fetch SHALL NOT count toward that bound. If another request's fetch made
the metadata fresh after this refresh's rotation was refused, the token endpoint SHALL rotate
again rather than refuse. A refresh token that is not live SHALL still be answered
`invalid_grant`.

A retired client that returns SHALL reuse its own record, and SHALL need a free slot in its
partition like a new client, so that revival can never take a partition past its bound.

The provenance partition SHALL be unchanged: the three partitions keep separate bounds, and
reclaim SHALL NOT move a slot between them.

#### Scenario: An expired auto-registered client returns its slot

- **WHEN** an auto-registered client's metadata has been expired beyond the lapsed connector grace period
- **THEN** the sweep retires it in addition to disabling it
- **AND** the auto-registered partition reports one more slot free
- **AND** the operator and generic partitions' headroom is unchanged

#### Scenario: A connector that never connected returns its slot within a day

- **WHEN** an auto-registered client that never held a grant has been disabled, and its last registration is older than the idle client grace period
- **THEN** the sweep retires it, without waiting for the longer grace of a connector that held a grant

#### Scenario: An operator changes a bound

- **WHEN** an operator changes a partition's stored bound
- **THEN** the next admission in that partition uses the new bound, without a migration
- **AND** the headroom report shows it

#### Scenario: A retired client asks for a token

- **WHEN** a client whose registration retired, or that was never registered, exchanges a code or a refresh token
- **THEN** the token endpoint answers `invalid_client`, so a client that registers dynamically registers again

#### Scenario: A connector's lapsed metadata is fetched again at refresh

- **WHEN** an auto-registered client presents a refresh token while its metadata has lapsed
- **THEN** the token endpoint fetches the metadata again only if the refresh token is live, and then rotates it
- **AND** if the fetch or a check fails, the token endpoint answers a retryable server error, and the refresh token stays unspent

#### Scenario: A returning client id reuses its own record

- **WHEN** a retired client id registers again from an admitted host while its partition has a free slot
- **THEN** its existing record is revived rather than a second record created
- **AND** it takes that one free slot

#### Scenario: A returning client finds its partition full

- **WHEN** a retired client id registers again while its partition is full
- **THEN** registration is refused as for a new client, and the record stays retired

#### Scenario: An idle generic client returns its slot

- **WHEN** a generic client has held no grant, code, token or authorization in progress for the idle client grace period
- **THEN** the sweep disables and retires it
- **AND** the generic partition reports one more slot free
- **AND** its client identifier is no longer admitted at any stage

#### Scenario: A live client keeps its slot

- **WHEN** retirement is evaluated for a client that holds a grant that is not revoked, an unexpired code, access token or refresh token, or an authorization in progress
- **THEN** retirement is refused and the client keeps its slot
- **AND** the refusal does not depend on how old the client is

#### Scenario: A retired bootstrap client stays unusable

- **WHEN** a client that carried reviewer bootstrap history is retired
- **THEN** it still cannot be enabled or repurposed
- **AND** its bootstrap provenance is still readable

#### Scenario: The first-party client is never reclaimed

- **WHEN** any path tries to retire the first-party client
- **THEN** the database refuses, and the client still takes no slot

#### Scenario: Exhaustion is visible before it blocks admission

- **WHEN** an operator reads control-plane state
- **THEN** the bound and use of each partition are reported as authoritative server state
- **AND** the reported bound is the one the database enforces, not a value restated by tooling

### Requirement: OAuth maintenance runs on a schedule

The control plane SHALL run OAuth maintenance from its scheduled reconcile job: delete
expired authorization transactions, codes and tokens, disable CIMD clients whose metadata
expired, and retire clients as the slot reclaim requirement states. Each run SHALL be
bounded. A failed run SHALL fail the scheduled job without stopping the job's other work.

#### Scenario: The scheduled job runs maintenance

- **WHEN** the reconcile job runs
- **THEN** the maintenance sweep runs beside billing and Cloud reconciliation
- **AND** the job reports how many clients it disabled and retired, without client identities

#### Scenario: Maintenance fails

- **WHEN** the maintenance sweep fails
- **THEN** billing and Cloud reconciliation still complete in that run
- **AND** the job answers with a failure, so the scheduler records and alerts on it

### Requirement: The client population check is constant-cost and exact

The check that a client may take a slot in its population partition SHALL cost the same at any number of clients. It SHALL read a count of the partition's unretired clients that every write to the clients keeps current, not count the clients. Concurrent registrations SHALL never take a partition past its bound. The count SHALL be recounted exactly at least once an hour, and the sweep SHALL report any difference it corrected.

#### Scenario: Two connectors race for the last slot

- **WHEN** two connector registrations arrive while their partition has one free slot
- **THEN** one registration takes the slot and the other is refused
- **AND** the partition reports itself full, not past full

#### Scenario: Every write keeps the count

- **WHEN** registrations, revivals, moves between partitions, retirements and deletions run concurrently
- **THEN** each partition's count equals an exact count of its unretired clients

#### Scenario: The check at the load target

- **WHEN** a partition holds 500,000 unretired clients
- **THEN** a registration's partition check and the operator headroom report each take under one millisecond of database time

#### Scenario: A count that drifted is corrected

- **WHEN** a write bypassed the counting triggers
- **THEN** the next hourly recount sets the exact count and the sweep reports the drift it corrected

### Requirement: Generic MCP Clients Are Admitted Without Certification

A client that no marketplace distributes SHALL be admissible without a configuration digest or a platform. Such a client SHALL carry admission mode `generic` and no `client_platform`, or, as a lane-admitted CIMD client, admission mode `cimd` and no `client_platform`. Its admission SHALL read no artifact, certification or cohort state.

The generic arm SHALL be part of the shared admission rule that authorization, consent, owner attachment, invite admission, token exchange, bearer use, the MCP lookup and refresh apply, so that a client admitted at one stage is admitted at all of them. Marketplace reviewer credential redemption SHALL exclude the generic arm and the lane, and SHALL admit only pinned and allowlisted clients.

Pinned and host-allowlist admission SHALL be unchanged in behaviour. Apart from lane-admitted CIMD clients, the generic arm SHALL NOT admit a client of any other mode.

#### Scenario: A generic client authorizes and calls MCP

- **WHEN** an enabled generic client presents an exact redirect, resource, scopes, state and PKCE challenge, and the authenticated identity already owns a tenant
- **THEN** the client is admitted, a grant is issued, and the same client is admitted at token exchange, bearer use, the MCP lookup and refresh

#### Scenario: A generic client is refused without an invite

- **WHEN** a generic client authorizes for an identity that holds neither an unspent invite nor an existing tenant
- **THEN** no tenant, entitlement, grant or token is created, and the refusal does not disclose whether that identity is known

#### Scenario: Certified admission is unaffected

- **WHEN** a pinned or host-allowlist client authorizes while the generic lane is enabled
- **THEN** it is admitted on exactly the terms it was before
- **AND** withdrawing its host stops a host-allowlist client at every stage while the lane is disabled, and leaves it admitted through the lane while the lane is enabled

#### Scenario: A generic client is admitted where no platform cohort exists

- **WHEN** a generic client authorizes while no certified artifact exists for any platform
- **THEN** admission succeeds on the generic arm, which reads only the client's admission mode, its enabled flag and the lane state

#### Scenario: A lane-admitted CIMD client redeems no reviewer credential

- **WHEN** a client that only the generic lane admits begins a marketplace reviewer credential redemption
- **THEN** the redemption refuses it, because reviewer redemption admits only pinned and allowlisted clients

### Requirement: Generic Admission Is Disabled Until Deliberately Enabled

The generic lane SHALL be governed by authoritative server state that the admission predicates read directly, not by process configuration alone, so that one operator action enables or withdraws it everywhere atomically. It SHALL be disabled by default.

While disabled, the authorization server metadata document SHALL NOT advertise a `registration_endpoint`, the registration endpoint SHALL refuse every request indistinguishably from an unknown route, and no previously registered generic client SHALL be admitted at any stage. No CIMD client from a host outside the allowlist SHALL be registered or admitted either, and the server SHALL fetch no metadata for it.

#### Scenario: The lane is disabled

- **WHEN** any generic client authorizes, exchanges, refreshes or calls MCP while the lane is disabled
- **THEN** every stage refuses, and metadata advertises no registration endpoint

#### Scenario: An unlisted CIMD client arrives while the lane is disabled

- **WHEN** a client identifies by an HTTPS metadata document on a host outside the allowlist while the lane is disabled
- **THEN** authorization fails without fetching that host's document, registering a client, or disclosing the lane's state

#### Scenario: The lane is withdrawn after clients registered

- **WHEN** an operator disables the lane while generic or lane-admitted CIMD clients hold live grants
- **THEN** those clients stop being admitted at every stage without any per-client action
- **AND** pinned and allowlisted CIMD clients are unaffected

### Requirement: Dynamic Client Registration Is Bounded And Non-Enumerating

Registration SHALL follow RFC 7591 and register every client as a public client using the PKCE authorization code flow, with `token_endpoint_auth_method` of `none`. A request for a client-secret method SHALL be answered with `none`, as RFC 7591 permits; a request for a method that needs a client-held key SHALL be refused. Every redirect URI SHALL be an already-canonical https URL without credentials or fragment and within a bounded length, additionally permitting loopback http for local clients that are served from no host. The response SHALL report only what the server honours for the client.

Registration SHALL be rate limited per requesting address, keying an IPv6 address by its /64, and SHALL occupy the generic population partition, separate from operator-registered and allowlisted auto-registered CIMD clients, so that an anonymous flood exhausts only that partition. Lane-admitted CIMD clients count in the same generic partition.

A registration request SHALL NOT be able to create, modify, enable or rewrite a client of any other admission mode. Every failure SHALL return one indistinguishable response, disclosing nothing about existing clients, admitted hosts, or whether the lane is enabled.

#### Scenario: An unknown client registers and then authorizes

- **WHEN** a previously unseen MCP client registers with a valid https or loopback redirect while the lane is enabled
- **THEN** it receives a client identifier and may immediately begin one authorization transaction

#### Scenario: Registration is flooded

- **WHEN** registrations arrive beyond the per-address rate limit or beyond the generic population bound
- **THEN** further registrations are refused, and so are new lane-admitted CIMD clients, which share the generic partition
- **AND** operator and allowlisted CIMD client capacity remain unaffected

#### Scenario: Registration targets an existing client

- **WHEN** a registration request names or collides with an operator-managed, bootstrap-pinned, or auto-registered CIMD client
- **THEN** that client is left exactly as it was, and the response is indistinguishable from any other refusal

#### Scenario: Registration declares an unsafe redirect

- **WHEN** a registration declares a non-https non-loopback redirect, a redirect carrying credentials or a fragment, or an over-long redirect
- **THEN** registration fails and no client row is written

### Requirement: An OAuth Client Carries A Stored Context

Every OAuth client SHALL carry a `client_context` of `coding` or `conversation`, set at registration from redirect shape — all-loopback redirects mean `coding`, otherwise `conversation` — and read, not re-derived, by the gateway, transfer tools and Home. The grant's owner SHALL be able to override it for their own grant only, through an owner-authorized mutation answering malformed, unknown and foreign app identifiers indistinguishably; re-registration SHALL preserve the stored choice.

#### Scenario: Registration stores the derived context

- **WHEN** a client registers with only loopback redirects, or with any non-loopback redirect, under any admission mode
- **THEN** the stored row carries `coding` or `conversation` respectively

#### Scenario: The owner changes an app's context

- **WHEN** the owner of the grant's tenant sets a connected app's context through the authorized route
- **THEN** that grant's stored override changes, and the gateway's next lookup for that grant and the owner's Home app list reflect it

#### Scenario: Another owner's context is unaffected

- **WHEN** two owners hold grants to the same client and one changes the context
- **THEN** the other owner's app list and gateway lookups keep the registration-derived context

#### Scenario: A non-owner changes an app's context

- **WHEN** an authenticated identity that does not own the grant's tenant targets an app, or the app ID is malformed or unknown
- **THEN** the response is indistinguishable from an unknown app and no row changes

#### Scenario: Re-registration preserves the owner's choice

- **WHEN** a self-registering client whose context the owner changed re-registers or refreshes its registration
- **THEN** the stored context remains the owner's choice, not the derived default

### Requirement: A Client's Verified Host Is Shown Apart From Its Claimed Name

For a client admitted by Client ID Metadata Document, the consent page and app surfaces SHALL present the verified host that serves the client's document (`cimd_host`) as the vouching identity, and SHALL present the client's self-declared `client_name` only as the client's own claim. No surface SHALL imply that a self-declared name proves product identity. For a client with no metadata host, the self-declared name SHALL continue to be shown as a claim alone.

#### Scenario: A lane-admitted CIMD client asks for consent

- **WHEN** the consent page renders for a CIMD client whose host is not allowlisted
- **THEN** it shows the verified serving host separately from the client-supplied name

#### Scenario: A CIMD client declares a famous name

- **WHEN** a CIMD client's document names itself after another product
- **THEN** the consent page shows that name as the client's own claim beside the host that served the document, never as verified identity

### Requirement: Authorization requests are limited by network

The authorize route SHALL allow at most 60 starts per IPv4 address or IPv6 /64 in each fixed 10-minute window. For IPv6, the route SHALL then allow at most 500 starts per /48 in its own fixed 10-minute window. An IPv4 caller SHALL meet only its address limit. The route SHALL count retries and check each applicable limit before it writes a pending authorization.

#### Scenario: An office reaches its address limit

- **WHEN** an office behind one IPv4 address or IPv6 /64 makes 60 starts in a window, including retries
- **THEN** the route refuses further starts from that address or /64 until the window ends
- **AND** anyone the route refused can try again in the next window

#### Scenario: Networks share the limit for one IPv6 /48

- **WHEN** requests from several /64 networks in one /48 reach 500 starts in a window
- **THEN** until the window ends, the route answers further requests from that /48 with 429 and a retry time, and writes no pending authorization
- **AND** a request from another /48 or from an IPv4 address still starts an authorization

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

The application SHALL record, per app origin, the last time the legacy token endpoint issued tokens, after the response. Only a successful code exchange or refresh SHALL count. The record SHALL add no latency to the token response, and a failed write SHALL NOT fail it.

#### Scenario: A live legacy connection refreshes

- **WHEN** a client exchanges a code or refreshes at the legacy token endpoint of an app origin
- **THEN** the record shows a call on that origin within the last hour

#### Scenario: Calls any visitor can make are not evidence

- **WHEN** a legacy authorize, register or revoke call succeeds, or a call arrives on the Evermatter path
- **THEN** the record does not change

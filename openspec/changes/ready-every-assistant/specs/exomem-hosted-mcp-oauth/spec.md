## ADDED Requirements

### Requirement: A shared limit never refuses a call whose credential is valid

A limit that the users of one assistant share, such as its servers' network address, SHALL NOT refuse a call whose credential is valid, except the token endpoint's coarse per-network-address ceiling. A missing or wrong credential SHALL get its ordinary answer, never a 429 in its place. A refresh token SHALL also draw on a per-grant limit that counts only a live token of the presenting client. Registration's per-network-address limit and the per-client metadata refetch limit are separate rules.

#### Scenario: One assistant's users connect at launch

- **WHEN** the users of one assistant, all under one client ID, start authorizing within an hour of each other
- **THEN** no authorize limit keyed on the client ID refuses them
- **AND** each network address keeps its own authorize limit, keyed by its /64 for an IPv6 address

#### Scenario: An assistant's servers call from one network address

- **WHEN** an assistant's servers exchange and refresh credentials and call MCP for all its users through a few network addresses
- **THEN** every call with a valid credential is served, whatever other calls from those addresses presented
- **AND** one tenant's calls stay bounded by the identity limit

#### Scenario: A wrong credential gets its own answer

- **WHEN** a call presents a missing or wrong bearer, refresh token or authorization code, however many such calls its network address has made
- **THEN** it gets the refusal it would get otherwise, and no 429 replaces it

#### Scenario: A network address passes the coarse token ceiling

- **WHEN** one network address sends more than 6,000 token requests in a minute
- **THEN** a further request from it gets a 429 before its form is read, until the minute ends

#### Scenario: A client loops on one grant

- **WHEN** a client presents live refresh tokens of one grant more than ten times in ten minutes
- **THEN** the token endpoint refuses further presentations for that grant
- **AND** other grants from the same network address are unaffected

#### Scenario: A token that is not live takes nothing from a grant's limit

- **WHEN** a client presents a spent refresh token, a made-up one, or another client's token of that grant
- **THEN** the presentation draws nothing on that grant's limit

#### Scenario: A flood of registrations from one network address

- **WHEN** dynamic registrations from one network address pass 500 in ten minutes
- **THEN** the system refuses them as the next requirement says

### Requirement: A registration refused by the network address's limit names its wait

A registration refused by its network address's limit while the generic lane is enabled SHALL answer 429 with a `Retry-After` header of the seconds until the limit's window ends, and an empty body. This is the one exception to the single indistinguishable refusal of dynamic registration: the metadata document already advertises the endpoint then. Every other refusal, and every refusal while the lane is disabled, SHALL stay the empty 404.

#### Scenario: An assistant registers past the limit while the lane is enabled

- **WHEN** a network address passes 500 registrations in ten minutes and the lane is enabled
- **THEN** the next registration gets a 429 with `Retry-After` set to the seconds left in the window and an empty body
- **AND** the assistant's retry after that wait registers

#### Scenario: The same flood while the lane is disabled

- **WHEN** a network address passes the limit while the lane is disabled
- **THEN** the answer is the empty 404, which discloses nothing about the lane

#### Scenario: Any other registration refusal

- **WHEN** a registration is malformed, unsafe or meets a full generic partition with no unused client to replace
- **THEN** the answer is the empty 404 with no `Retry-After`

### Requirement: A full generic partition admits a registration by replacing the oldest unused client

When the generic partition is full, a registration SHALL take the slot of the oldest generic client that no grant ever named and that holds no live grant, authorization transaction or code, retiring that client in the same transaction. A client that held a grant, or holds any of that, SHALL NOT be retired this way. Registrations SHALL NOT exceed the partition's bound. When no client can be replaced, the registration is refused.

#### Scenario: A full partition admits a registration

- **WHEN** the generic partition is full and a client that no grant ever named holds nothing live
- **THEN** a new registration retires the oldest such client and is admitted

#### Scenario: A client that is connecting or was granted keeps its slot

- **WHEN** the generic partition is full and every client has a live authorization transaction or code, or has held a grant
- **THEN** a new registration is refused and no client is retired

#### Scenario: Concurrent registrations at the bound

- **WHEN** many registrations arrive at once while the partition is full
- **THEN** each takes a different slot and the partition never holds more clients than its bound

### Requirement: Generic registration admits a private-use scheme redirect and drops redirects it cannot use

A generic client registration SHALL admit a private-use URI scheme redirect (RFC 8252 section 7.1) beside https and loopback http, and SHALL refuse a scheme that runs script or carries or reads inline, local or browser-internal content, and any redirect with credentials or a fragment. An entry that is not admissible SHALL be dropped. The response SHALL list the redirects registered, and registration SHALL be refused only when none remains.

#### Scenario: An app registers its own scheme

- **WHEN** a client registers `cursor://anysphere.cursor-mcp/oauth/callback`
- **THEN** it is registered, and authorization delivers its code to that exact redirect

#### Scenario: A list mixes a usable redirect with one nobody can deliver to

- **WHEN** a client registers a loopback redirect together with an entry that is not a URI
- **THEN** the loopback redirect is registered and the response lists only it

#### Scenario: Only a script or inline-content scheme is offered

- **WHEN** a client registers a `javascript:` or `data:` redirect alone
- **THEN** registration is refused and no client row is written

### Requirement: A refused authorize request names its check for the operator

The authorization endpoint SHALL emit one content-free event for each refused or admitted request, and SHALL keep its answers to the client. A refusal names one reason: `resource`, `redirect`, `state`, `pkce_method`, `challenge`, `scope`, `parameters`, `response_type`, `scope_required`, `unknown_client` or `rate_limited`. Every event names the client kind and whether a resource, scope and `offline_access` were present, and MUST NOT carry a client ID, redirect, state, scope text or identity.

#### Scenario: A connector's redirect is refused

- **WHEN** a client presents a redirect that its registration does not hold
- **THEN** the client receives the same `invalid_request` as before
- **AND** the operator's event names the `redirect` reason and the client kind
- **AND** the event carries no client ID, redirect, state or scope text

#### Scenario: Only one Cloud scope is requested

- **WHEN** a client requests only one of the two Cloud scopes
- **THEN** the client receives `invalid_scope`, as before
- **AND** the operator's event names the `scope_required` reason

#### Scenario: A network address spends its authorize limit

- **WHEN** a network address passes its authorize limit
- **THEN** the client receives the same 429 as before
- **AND** the operator's event names the `rate_limited` reason

#### Scenario: The event names the registrant's public values only

- **WHEN** a request names an operator-registered client, a CIMD client or a dynamically registered client
- **THEN** the event adds the platform for the operator-registered client and the metadata host for the CIMD client
- **AND** the event for a dynamically registered client adds nothing beyond its kind

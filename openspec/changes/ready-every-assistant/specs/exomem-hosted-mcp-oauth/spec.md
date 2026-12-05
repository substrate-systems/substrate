## ADDED Requirements

### Requirement: OAuth and gateway limits count failures, not the successes of many users

A limit that the users of one assistant share, such as a client ID or its servers' network address, SHALL NOT refuse a call that succeeds. The token endpoint and the gateway SHALL check the credential first and count only a refused or missing one against the network address; a valid credential SHALL be served whatever the count. A refresh token SHALL also draw on a limit per grant. No limit SHALL key on a client ID. Each limit value SHALL live in one commented module.

#### Scenario: One assistant's users connect at launch

- **WHEN** the users of one assistant, all under one client ID, start authorizing within an hour of each other
- **THEN** no limit keyed on the client ID refuses them
- **AND** each network address keeps its own authorize limit, keyed by its /64 for an IPv6 address

#### Scenario: An assistant's servers call from one network address

- **WHEN** an assistant's servers exchange and refresh credentials and call MCP for all its users through a few network addresses
- **THEN** their successful calls take nothing from the per-network-address limits
- **AND** one tenant's calls stay bounded by the identity limit

#### Scenario: A network address presents wrong credentials

- **WHEN** one network address presents more than 120 refused token requests in a minute, or 120 failed or missing bearers in a minute
- **THEN** a further refused call from it gets a 429 in place of its refusal until the minute ends

#### Scenario: A valid credential from a network address that has spent its count

- **WHEN** a network address has spent its failure count and a call from it carries a valid credential
- **THEN** the token endpoint and the gateway serve the call

#### Scenario: A client loops on one grant

- **WHEN** a client presents refresh tokens of one grant more than ten times in ten minutes
- **THEN** the token endpoint refuses further presentations for that grant
- **AND** other grants from the same network address are unaffected

#### Scenario: A flood of registrations

- **WHEN** dynamic registrations from one network address pass 500 in ten minutes, or the generic partition is full
- **THEN** the system refuses them, a registration past the limit as the next requirement says and a full partition with the one indistinguishable refusal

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

- **WHEN** a registration is malformed, unsafe or meets a full generic partition
- **THEN** the answer is the empty 404 with no `Retry-After`

### Requirement: A registration that no grant named retires after an hour

A generic client that no grant ever named and that holds no live authority SHALL be retired one hour after its registration. A generic client that held a grant keeps the idle client grace period. A client with an authorization in progress SHALL NOT be retired.

#### Scenario: An abandoned registration returns its slot

- **WHEN** a generic client that no grant ever named is more than an hour old and holds nothing live
- **THEN** the sweep disables and retires it

#### Scenario: A client that is connecting keeps its slot

- **WHEN** a generic client is under an hour old, or has an authorization in progress
- **THEN** the sweep leaves it enabled

#### Scenario: A client that held a grant keeps the longer grace

- **WHEN** a generic client's only grant ended two hours ago
- **THEN** the sweep leaves it enabled until the idle client grace period passes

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

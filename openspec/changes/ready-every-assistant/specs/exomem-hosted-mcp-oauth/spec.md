## ADDED Requirements

### Requirement: A shared limit never refuses a call whose credential is valid

A limit that the users of one assistant share SHALL NOT refuse a call whose credential is valid, except the coarse per-network-address ceilings of the token and revocation endpoints. A missing or wrong credential SHALL get its ordinary answer, not a 429. A refresh token SHALL also draw on a per-family limit, one family being one code exchange's chain of tokens, that counts only a live token of the presenting client. Registration's network limits and the metadata refetch limit are separate rules.

#### Scenario: One assistant's users connect at launch

- **WHEN** the users of one assistant, all under one client ID, start authorizing within an hour of each other
- **THEN** no authorize limit keyed on the client ID refuses them
- **AND** each network address keeps its own authorize limit, keyed by its /64 for an IPv6 address

#### Scenario: An assistant's servers call from one network address

- **WHEN** an assistant's servers exchange and refresh credentials and call MCP for all its users through a few network addresses
- **THEN** every call with a valid credential is served below the coarse ceiling, whatever other calls from those addresses presented
- **AND** one tenant's calls stay bounded by the identity limit

#### Scenario: A wrong credential gets its own answer

- **WHEN** a call presents a missing or wrong bearer, refresh token or authorization code, however many such calls its network address has made
- **THEN** it gets the refusal it would get otherwise, and below the coarse ceiling no 429 replaces it

#### Scenario: A network address passes the coarse token ceiling

- **WHEN** one network address sends more than 6,000 token requests in a minute
- **THEN** a further request from it gets a 429 before its form is read, until the minute ends

#### Scenario: A network address passes the coarse revocation ceiling

- **WHEN** one network address, keyed by its /64 for an IPv6 address, sends more than 6,000 revocation requests in a minute
- **THEN** a further request from it gets a 429 before its body is read, until the minute ends

#### Scenario: A client loops on one token family

- **WHEN** a client presents live refresh tokens of one family more than 200 times in ten minutes
- **THEN** the token endpoint refuses further presentations for that family
- **AND** other families from the same network address are unaffected, including the other devices that use the same client ID and grant

#### Scenario: Parallel sessions that share one credential

- **WHEN** 64 sessions that reused one spent refresh token each refresh their own chain within ten minutes
- **THEN** every refresh is served, because the per-family limit sits above two presentations for each of 65 chains

#### Scenario: A token that is not live takes nothing from a family's limit

- **WHEN** a client presents a spent refresh token, a made-up one, or another client's token of that family
- **THEN** the presentation draws nothing on that family's limit

#### Scenario: A flood of registrations from one network address

- **WHEN** dynamic registrations from one network address pass 500 in ten minutes
- **THEN** the system refuses them as the next requirement says

#### Scenario: A holder of one IPv6 /48 registers from many /64s

- **WHEN** fewer than 15,000 generic slots are free and dynamic registrations from the /64s of one /48 pass 5,000 in ten minutes
- **THEN** the system refuses them as the next requirement says
- **AND** a registration that its /64 refused spends nothing from the /48

#### Scenario: A neighbour in a shared /48 spends its budget while the partition has room

- **WHEN** at least 15,000 generic slots are free and other /64s of one /48 have used its 5,000 in ten minutes
- **THEN** a registration from another /64 of that /48 is admitted by its /64 key alone

### Requirement: A registration that finds no room names its wait

While the generic lane is enabled, a registration refused by a network limit (its address, or for IPv6 its /64 or /48) SHALL answer 429 with `Retry-After` of the seconds until that limit's window ends, and one refused for a full generic partition SHALL answer 429 with `Retry-After` of 60, the sweep's interval, each with an empty body. The second answer discloses that the partition is full. Every other refusal, and every refusal while the lane is disabled, SHALL stay the empty 404.

#### Scenario: An assistant registers past the limit while the lane is enabled

- **WHEN** a network address passes 500 registrations in ten minutes and the lane is enabled
- **THEN** the next registration gets a 429 with `Retry-After` set to the seconds left in the window and an empty body
- **AND** the assistant's retry after that wait registers

#### Scenario: A registration meets a full partition

- **WHEN** the generic partition has no free slot and the lane is enabled
- **THEN** the registration gets a 429 with `Retry-After` of 60 and an empty body, and registers nothing
- **AND** a retry after the next sweep registers when that sweep retired a client

#### Scenario: Either refusal while the lane is disabled

- **WHEN** a network address passes the limit, or the partition is full, while the lane is disabled
- **THEN** the answer is the empty 404, which discloses nothing about the lane

#### Scenario: Any other registration refusal

- **WHEN** a registration is malformed or unsafe, or storage fails
- **THEN** the answer is the empty 404 with no `Retry-After`

### Requirement: The sweep keeps free slots in the generic partition

The OAuth sweep SHALL keep 15,000 slots free in the generic partition by retiring its oldest never-granted clients of any admission mode, at most 15,000 a run, and spare a client touched within the hour or holding a grant or live authority (an authorization transaction, code or token). Registration SHALL NOT retire a client or take the cohort lock, and one finding no slot is refused until a sweep makes one. It waits on the partition counter only while a sweep that retired clients is uncommitted.

#### Scenario: A flood fills the partition

- **WHEN** fewer than 15,000 slots are free and never-granted clients older than an hour exist
- **THEN** the sweep retires the oldest first, only down to 15,000 free slots, and counts them
- **AND** a later registration is admitted

#### Scenario: A client in use keeps its slot

- **WHEN** a never-granted client is under an hour old or was touched within it, has ever held a grant, or holds live authority
- **THEN** the sweep leaves it, even when the partition has no free slot

#### Scenario: A flood outruns the sweep

- **WHEN** registrations pass 15,000 a minute, or pass the partition's free slots within one hour
- **THEN** registrations get the 429 above until the flood stops or its clients pass the hour
- **AND** no client in use is retired

#### Scenario: A client gains authority after the sweep chose it

- **WHEN** a never-granted client that the sweep chose before taking the cohort lock starts authorizing, is touched or is granted before the sweep takes it
- **THEN** the sweep leaves it and retires only the chosen clients that still qualify
- **AND** the sweep's read of the unused clients stops after the slots the partition lacks, however many unused clients exist

#### Scenario: A running sweep that retired nothing does not stop registration

- **WHEN** the cohort lock is held exclusively by a sweep that has retired no client
- **THEN** a registration takes no cohort lock and finishes without waiting for the sweep, and a registration at a full partition is refused at once

#### Scenario: A running sweep that retired clients delays registration at the counter

- **WHEN** a sweep has retired a client and has not committed
- **THEN** a registration waits on the partition counter until the sweep commits, and then proceeds

### Requirement: Registration admits https, loopback and private-use scheme redirects and drops the rest

A registration SHALL admit only canonical https URLs, loopback http URLs and private-use scheme URLs (RFC 8252 section 7.1) as redirects, each of bounded length and without credentials or a fragment. A private-use URL is hierarchical (`scheme:/`) and its scheme is longer than one letter and none of http, https, ws, wss, ftp, ftps, file, blob, data, javascript, vbscript, about, view-source or filesystem. It SHALL drop other entries, list those registered, and refuse when none remains.

#### Scenario: An app registers its own scheme

- **WHEN** a client registers `cursor://anysphere.cursor-mcp/oauth/callback`
- **THEN** it is registered, and authorization delivers its code to that exact redirect

#### Scenario: A list mixes a usable redirect with one nobody can deliver to

- **WHEN** a client registers a loopback redirect together with an entry that is not a URI
- **THEN** the loopback redirect is registered and the response lists only it

#### Scenario: Only a script or inline-content scheme is offered

- **WHEN** a client registers a `javascript:` or `data:` redirect alone
- **THEN** registration is refused and no client row is written

### Requirement: A request that fails before consent never redirects to a private-use scheme

When an authorization request fails before consent and its registered redirect is a private-use scheme, the authorization endpoint SHALL answer with a redirect to its own page and SHALL NOT redirect to that scheme. Anyone can register such a redirect, and following it would launch the program that owns the scheme (RFC 9700 section 4.11.2). A web or loopback redirect keeps the error callback.

#### Scenario: A private-use client sends an unusable request

- **WHEN** a request with a private-use redirect names only one Cloud scope, or a response type other than `code`
- **THEN** the answer is a redirect to the endpoint's own page, whose address carries neither the request's `state` nor an error code

#### Scenario: A loopback client sends an unusable request

- **WHEN** the same request comes from a client whose redirect is loopback http
- **THEN** the error returns to that redirect with its error code and `state`, as before

### Requirement: A private-use client is named by its scheme

The consent page and the Home app list SHALL name a client that sent no name by its redirect's host only for an https or loopback redirect. For a private-use scheme redirect they SHALL name it by the scheme and mark that name as the app's own claim, because the text after the scheme is no host that the server verified.

#### Scenario: A private-use redirect names a web host

- **WHEN** a client with no name registers `xclaude://claude.ai/callback`
- **THEN** the consent page and the Home app list name it `xclaude` as the app's own claim, and name no `claude.ai`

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

## MODIFIED Requirements

### Requirement: Dynamic Client Registration Is Bounded And Non-Enumerating

Registration SHALL follow RFC 7591 and register every client as a public client using the PKCE authorization code flow, with `token_endpoint_auth_method` of `none`. A request for a client-secret method SHALL be answered with `none`, as RFC 7591 permits; a request for a method that needs a client-held key SHALL be refused. Redirect URIs SHALL follow the redirect requirement below. The response SHALL report only what the server honours for the client.

Registration SHALL be rate limited per requesting address, keying an IPv6 address by its /64 and, while the generic partition has fewer than 15,000 free slots, by its /48 as well, and SHALL occupy the generic population partition, separate from operator-registered and allowlisted auto-registered CIMD clients, so that an anonymous flood exhausts only that partition. Lane-admitted CIMD clients count in the same generic partition.

A registration request SHALL NOT be able to create, modify, enable or rewrite a client of any other admission mode. Every failure SHALL return one indistinguishable empty 404, disclosing nothing about existing clients, admitted hosts, or whether the lane is enabled, except the 429 that the wait requirement below names.

#### Scenario: An unknown client registers and then authorizes

- **WHEN** a previously unseen MCP client registers with a valid https, loopback or private-use scheme redirect while the lane is enabled
- **THEN** it receives a client identifier and may immediately begin one authorization transaction

#### Scenario: Registration is flooded

- **WHEN** registrations arrive beyond a per-address or per-/48 rate limit or fill the generic partition
- **THEN** further registrations are refused, and so are new lane-admitted CIMD clients, which share the generic partition
- **AND** the sweep frees slots from the oldest never-granted clients, as the sweep requirement below says
- **AND** operator and allowlisted CIMD client capacity remain unaffected

#### Scenario: Registration targets an existing client

- **WHEN** a registration request names or collides with an operator-managed, bootstrap-pinned, or auto-registered CIMD client
- **THEN** that client is left exactly as it was, and the response is the empty 404 of a malformed request

#### Scenario: Registration declares an unsafe redirect

- **WHEN** every redirect a registration declares is neither https, loopback http nor an admissible private-use scheme, carries credentials or a fragment, or is over-long
- **THEN** registration fails and no client row is written
- **AND** an entry like that beside an admissible one is dropped, as the redirect requirement below says

### Requirement: Auto-Registered Clients Cannot Exhaust Operator Client Capacity

The bound on stored OAuth clients SHALL be partitioned so that clients created by unauthenticated first-authorization registration are counted separately from operator-managed clients. A retired client SHALL hold no slot, and re-registering a live client SHALL need no new slot in its own partition. Lane-admitted CIMD clients SHALL count in the generic partition with dynamic registrations, apart from allowlisted CIMD clients. Exhausting the auto-registration or the generic partition MUST NOT prevent an operator from registering or updating a client, and MUST NOT disable, evict, or rewrite any existing operator-managed client.

#### Scenario: Auto-registration partition is full

- **WHEN** the number of allowlisted auto-registered CIMD clients reaches its bound and a new unknown client authorizes on such a host
- **THEN** registration is refused, and the response is indistinguishable from an unknown client
- **AND** operator client registration and every already-admitted client continue to work

#### Scenario: Generic partition is full of lane-admitted CIMD clients

- **WHEN** lane-admitted CIMD clients and dynamic registrations together reach the generic bound, and a new dynamic registration or an unknown client on a host outside the allowlist arrives
- **THEN** registration is refused until the next sweep retires the oldest never-granted clients of the partition, lane-admitted CIMD clients included
- **AND** a retired lane-admitted CIMD client registers again at its next authorization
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
and its metadata has expired for the lapsed connector grace period; one that never held a
grant, once disabled and last registered longer ago than the idle client grace
period. A generic client SHALL be disabled and retired once it has held none of the
authority above for the idle client grace period, from its registration and from the last
change to any of its grants. The sweep SHALL also retire never-granted generic clients to
keep slots free.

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

#### Scenario: A flood's unused clients return their slots

- **WHEN** fewer than 15,000 generic slots are free and never-granted clients older than an hour hold none of the authority above
- **THEN** the sweep retires the oldest first, only down to 15,000 free slots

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

## ADDED Requirements

### Requirement: Customers share gateway slots across apps

The shared Cloud pool SHALL allow eight calls per tenant and four per app within a tenant. It SHALL allow 16 calls per process, unless one setting names another number from 16 to 64.
A slot limit SHALL leave the rate limits as they are.
The gateway SHALL release slots when replies end, fail or are cancelled.

#### Scenario: Routes share a pool

- **WHEN** a tenant uses MCP, delegated uploads, OAuth downloads, import recipient requests or discovery
- **THEN** all these calls count towards the same limits
- **AND** ticket downloads and upload sessions keep their own pools

#### Scenario: Four apps share one customer's slots

- **WHEN** four apps of one tenant each have two calls open and the rest of the pool is free
- **THEN** a ninth call from that tenant waits for a slot
- **AND** the gateway admits a call from another tenant at once

#### Scenario: The setting is out of range

- **WHEN** the setting for the number of calls is not a whole number from 16 to 64
- **THEN** the gateway does not start

#### Scenario: A request waits behind an earlier reply

- **WHEN** a client sends a request on a connection before the reply to its earlier request has ended
- **THEN** the later request takes no slot and reaches no lookup and no cell
- **AND** after the earlier reply it receives HTTP 503

#### Scenario: A held call returns

- **WHEN** a call waits for its cell to accept connections
- **THEN** it gives back its slots and must meet the slot limits again before it retries
- **AND** the gateway does not count the call against its rate limits a second time

### Requirement: A call waits for a shared slot for a short time

A call that meets a limit of the shared pool SHALL wait for a slot for at most three seconds in total. A waiting call SHALL hold no shared slot.
The waiting calls of one app SHALL start in order of arrival. Tenants with waiting calls SHALL take turns.
At most eight calls per tenant and 32 per process SHALL wait.
A call that gets no slot SHALL receive HTTP 429 with `RATE_LIMITED` and `Retry-After: 1`.

#### Scenario: An app sends more calls than it has slots

- **WHEN** an app with four open calls sends a fifth, and one of the four ends within three seconds
- **THEN** the gateway sends the fifth call to the cell and relays its answer
- **AND** the gateway counts the fifth call against its rate limits once

#### Scenario: No slot becomes free

- **WHEN** a call has waited for three seconds without a slot
- **THEN** the caller receives HTTP 429 with `Retry-After: 1`
- **AND** the cell never receives the call

#### Scenario: One tenant has too many calls

- **WHEN** eight calls of a tenant wait and the tenant sends another
- **THEN** the gateway refuses the new call at once with HTTP 429 and `Retry-After: 1`
- **AND** a call from a tenant below its limits still starts while the process has a free slot

#### Scenario: Two tenants wait

- **WHEN** calls of two tenants wait and slots become free one after the other
- **THEN** the gateway starts one call of each tenant in turn
- **AND** it passes over a tenant that is still at a limit of its own

#### Scenario: A caller leaves while its call waits

- **WHEN** the caller of a waiting call disconnects
- **THEN** the call stops waiting at once and makes room for another
- **AND** the cell never receives it

#### Scenario: A held call waits again

- **WHEN** a call waited for a slot, was then held for its cell, and finds no free slot after the hold
- **THEN** both of its waits for a slot last three seconds together at most

#### Scenario: An import recipient request waits

- **WHEN** an import recipient request waits for a slot
- **THEN** the wait counts towards the three seconds that the route has for its whole answer

#### Scenario: The gateway stops while calls wait

- **WHEN** the gateway starts to drain
- **THEN** the calls that already wait can still start and end
- **AND** new requests receive HTTP 503 with `Retry-After: 1`

### Requirement: The server has places for requests that come to wait

The server SHALL have a place for each slot of the shared pool and 32 more. A request SHALL hold a place from its arrival until its reply ends.
It SHALL hold none while it waits for a shared slot or for its cell, or while a pool of its own counts it. A call that gets a shared slot SHALL start, also if the server is full.

#### Scenario: All shared slots of the process are taken

- **WHEN** calls take all slots of the pool and another customer sends a call
- **THEN** the server accepts that call, and it waits for a shared slot

#### Scenario: The server has no free place

- **WHEN** a request arrives while every place in the server is taken
- **THEN** the server returns HTTP 503 with `Retry-After: 1` before it looks up the login

#### Scenario: Another request uses the place of a waiting call

- **WHEN** a call waits while the server is otherwise full
- **THEN** another request can take the place that the waiting call gave back
- **AND** the waiting call still starts when it gets a shared slot

### Requirement: Sign-in lookups have a limit of their own

The gateway SHALL look up the login of at most as many requests at once as the shared pool has slots. Requests whose callers left SHALL count separately, as the requirement on callers who leave says.
Further requests SHALL wait for their turn in order of arrival. This wait SHALL count towards the three seconds that a call waits for a shared slot.

#### Scenario: Many requests arrive at once

- **WHEN** more requests arrive than lookups may run at once
- **THEN** the later requests wait, and each starts its lookup when an earlier one ends

#### Scenario: A turn does not come in time

- **WHEN** a request has waited for its turn for three seconds
- **THEN** the gateway returns HTTP 503 with `Retry-After: 1` and starts no lookup for it

#### Scenario: A caller leaves before its turn

- **WHEN** the caller disconnects while its request waits for its turn
- **THEN** the gateway starts no lookup for it

### Requirement: An operator can read why the gateway refused calls

The gateway SHALL count the calls that it refused, by the limit that they met: app, tenant, process pool, too many waiting calls, or server. It SHALL also count the calls that waited and keep the longest wait.
The readiness answer SHALL contain these counts and the time at which they started. The platform publishes no route to that answer.
The counts SHALL name no tenant, app or person.

#### Scenario: An operator looks for the cause of refusals

- **WHEN** the gateway refused calls and an operator reads the readiness answer inside the cluster
- **THEN** the answer shows how many calls each limit refused since the process started

### Requirement: The gateway bounds the time to receive an MCP body

The gateway SHALL allow 120 seconds in total from the start of an MCP request to receive its body, including inspection and forwarding.
The deadline SHALL end when the complete body has arrived, read or not, or when the gateway starts its reply.
If the deadline expires, the gateway SHALL return HTTP 408 with `REQUEST_BODY_UNAVAILABLE`, close the connection, abort any upstream request and release the slots.

#### Scenario: Inspection gives way to streaming

- **WHEN** inspection stops after five seconds and bytes still arrive at the 120-second deadline
- **THEN** the gateway ends the request at that deadline even if it just received a byte

#### Scenario: The cell replies early

- **WHEN** the gateway starts to relay the cell's reply before it receives the complete MCP body
- **THEN** the body deadline leaves the reply stream open

#### Scenario: A lookup is slow while the body is incomplete

- **WHEN** the deadline expires while the gateway still waits for a lookup
- **THEN** the client receives HTTP 408 and its place in the server is free before the lookup settles

#### Scenario: A tool takes longer than the body deadline

- **WHEN** the body arrives in time and the cell takes more than 120 seconds to reply
- **THEN** the body deadline leaves the call and its reply stream open

### Requirement: Callers who leave cannot pile up lookups

A request SHALL give back its place in the server when its caller leaves. The gateway SHALL count each such request until the work that it started ends. It SHALL answer new requests with HTTP 503 and `Retry-After: 1` while that count is at four times the number of slots in the shared pool or above.

#### Scenario: Many callers leave during slow lookups

- **WHEN** that many callers have left and their lookups still run
- **THEN** a new request from any customer receives HTTP 503 and starts no lookup
- **AND** the gateway serves requests again once those lookups end

#### Scenario: A caller leaves during a download's login lookup

- **WHEN** a caller of a download leaves while the gateway looks up the login
- **THEN** the download keeps its place among the customer's download slots until that lookup ends
- **AND** the gateway asks no cell for the file

#### Scenario: A reply has no body

- **WHEN** the gateway answers calls without a body and their connections close
- **THEN** each call gives back one place in the server, and the server's limit still holds

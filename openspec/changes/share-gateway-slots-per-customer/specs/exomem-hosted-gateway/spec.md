## ADDED Requirements

### Requirement: Customers share gateway slots across apps

The shared Cloud pool SHALL allow 16 calls per process, eight per tenant and four per app within a tenant.
A slot limit SHALL leave the rate limits as they are. The shared pool SHALL return HTTP 429 with `RATE_LIMITED` when a call exceeds a slot limit.
The gateway SHALL release slots when replies end, fail or are cancelled.

#### Scenario: Routes share a pool

- **WHEN** a tenant uses MCP, delegated uploads, OAuth downloads, import recipient requests or discovery
- **THEN** all these calls count towards the same limits
- **AND** ticket downloads and upload sessions keep their own pools

#### Scenario: Four apps share one customer's slots

- **WHEN** four apps of one tenant each have two calls open and the rest of the pool is free
- **THEN** the gateway refuses a ninth call from that tenant and admits a call from another tenant
- **AND** the caller may retry after HTTP 429 even though the reply has no `Retry-After` header

#### Scenario: The server reaches its process limit first

- **WHEN** a call arrives while the server is at its process limit
- **THEN** the server returns HTTP 503 without `Retry-After` before the shared pool checks the call
- **AND** the caller may retry

#### Scenario: A request waits behind an earlier reply

- **WHEN** a client sends a request on a connection before the reply to its earlier request has ended
- **THEN** the later request takes no slot and reaches no lookup and no cell
- **AND** after the earlier reply it receives HTTP 503

#### Scenario: A held call returns

- **WHEN** a call waits for its cell to accept connections
- **THEN** it gives back its slots and must meet the slot limits again before it retries
- **AND** the gateway does not count the call against its rate limits a second time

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
- **THEN** the client receives HTTP 408 and the server slot is free before the lookup settles

#### Scenario: A tool takes longer than the body deadline

- **WHEN** the body arrives in time and the cell takes more than 120 seconds to reply
- **THEN** the body deadline leaves the call and its reply stream open

### Requirement: Callers who leave cannot pile up lookups

A request SHALL give back its server slot when its caller leaves. The gateway SHALL count each such request until the work that it started ends, and SHALL answer new requests with HTTP 503 while that count is at four times the number of server slots or above.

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
- **THEN** each call gives back one slot, and the process limit still holds

## ADDED Requirements

### Requirement: Customers share gateway slots across apps

The shared Cloud pool SHALL allow 16 calls per process, eight per tenant and four per app within a tenant.
A slot limit SHALL leave the rate limits as they are. The gateway SHALL return HTTP 429 with `RATE_LIMITED` when a slot limit is reached.
It SHALL release slots when replies end, fail or are cancelled.

#### Scenario: Routes share a pool

- **WHEN** a tenant uses MCP, delegated uploads, OAuth downloads, import recipient requests or discovery
- **THEN** all these calls count towards the same limits
- **AND** ticket downloads and upload sessions keep their own pools

#### Scenario: Four apps share one customer's slots

- **WHEN** four apps of one tenant each have two calls open and the rest of the pool is free
- **THEN** the gateway refuses a ninth call from that tenant and admits a call from another tenant

#### Scenario: A held call returns

- **WHEN** a call waits for its cell to accept connections
- **THEN** it gives back its slots and must meet all the limits again before it retries

### Requirement: The gateway bounds the time to receive an MCP body

The gateway SHALL allow 30 seconds from the start of an MCP request to receive its body, including inspection and forwarding.
If the body remains incomplete, the gateway SHALL abort any upstream request, release the slot and return HTTP 408 with `REQUEST_BODY_UNAVAILABLE`.
This deadline SHALL end when the gateway receives the complete body.

#### Scenario: Inspection gives way to streaming

- **WHEN** inspection stops after five seconds and bytes still arrive at the 30-second deadline
- **THEN** the gateway ends the request at that deadline even if it just received a byte

#### Scenario: A tool takes longer than the body deadline

- **WHEN** the body arrives in time and the cell takes more than 30 seconds to reply
- **THEN** the body deadline leaves the call and its reply stream open

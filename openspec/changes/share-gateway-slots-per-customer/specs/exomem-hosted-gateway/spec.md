## ADDED Requirements

### Requirement: Customers share gateway slots across apps

The shared Cloud pool SHALL allow eight calls per tenant and four per app within a tenant. It SHALL allow 16 calls per process, unless `EXOMEM_GATEWAY_MAX_INFLIGHT` names another number from 16 to 64. Each gateway process SHALL keep these limits for itself.
A slot limit SHALL leave the rate limits as they are.
The gateway SHALL release slots when replies end, fail, are cancelled or cannot be sent. The slot of a caller who leaves during a lookup SHALL return when that lookup has ended.

#### Scenario: Routes share a pool

- **WHEN** a tenant uses MCP, delegated uploads, OAuth downloads, import recipient requests or discovery
- **THEN** all these calls count towards the same limits
- **AND** ticket downloads and upload sessions keep their own pools

#### Scenario: Four apps share one customer's slots

- **WHEN** four apps of one tenant each have two calls open and the rest of the pool is free
- **THEN** a ninth call from that tenant waits for a slot
- **AND** the gateway admits a call from another tenant at once

#### Scenario: The setting is out of range

- **WHEN** `EXOMEM_GATEWAY_MAX_INFLIGHT` is set and is not a whole number from 16 to 64
- **THEN** the gateway does not start

#### Scenario: A request waits behind an earlier reply

- **WHEN** a client sends a request on a connection before the reply to its earlier request has ended
- **THEN** the later request takes no slot and reaches no lookup and no cell
- **AND** after the earlier reply it receives HTTP 503 without `Retry-After`

#### Scenario: A held call returns

- **WHEN** a call waits for its cell to accept connections
- **THEN** it gives back its slots and must meet the slot limits again before it retries
- **AND** it keeps its place among the held calls until it has a slot
- **AND** the gateway does not count the call against its rate limits a second time

#### Scenario: A caller leaves during a lookup

- **WHEN** a caller leaves while a lookup runs in its slot
- **THEN** the request keeps its slot until that lookup ends
- **AND** the gateway starts no request to the cell after it, unless it cannot see yet that the caller left

### Requirement: The gateway ends a query that takes too long

The gateway SHALL end each query of its shared database pool after ten seconds at the latest. This limit SHALL leave the web application's queries as they are.
The wait for a free connection of the pool comes before this and has a limit of ten seconds of its own.

#### Scenario: A login lookup never ends

- **WHEN** the database does not answer a login lookup within ten seconds
- **THEN** the gateway closes that connection and answers HTTP 503
- **AND** the request gives back its slot and its place

### Requirement: A call waits for a shared slot for a short time

A call that meets a limit of the shared pool SHALL wait for a slot. The wait SHALL end at most ten seconds after the request arrived, and a held call's waits SHALL last ten seconds together at most. A waiting call SHALL hold no shared slot.
A call that gets no slot SHALL receive HTTP 429 with `RATE_LIMITED` and `Retry-After: 1`.

#### Scenario: An app sends more calls than it has slots

- **WHEN** an app with four open calls sends a fifth, and one of the four ends within ten seconds
- **THEN** the gateway sends the fifth call to the cell and relays its answer
- **AND** the gateway counts the fifth call against its rate limits once

#### Scenario: No slot becomes free

- **WHEN** ten seconds have passed since a call arrived and it has no slot
- **THEN** the caller receives HTTP 429 with `Retry-After: 1` and the message
- **AND** the cell never receives the call

#### Scenario: The login lookup is slow

- **WHEN** the lookup of a call's login took nine seconds and the call finds no free slot
- **THEN** the call waits for one more second at most

#### Scenario: A caller leaves while its call waits

- **WHEN** the caller of a waiting call with a small body disconnects
- **THEN** the call stops waiting at once and makes room for another
- **AND** the cell never receives it

#### Scenario: A held call waits again

- **WHEN** a call waited for a slot, was then held for its cell, and finds no free slot after the hold
- **THEN** both of its waits for a slot last ten seconds together at most

#### Scenario: An import recipient request waits

- **WHEN** an import recipient request waits for a slot
- **THEN** the wait counts towards the three seconds that the route has for its whole answer

#### Scenario: The gateway stops while calls wait

- **WHEN** the gateway starts to drain
- **THEN** the calls that already wait can still start and end
- **AND** new requests receive HTTP 503 with `Retry-After: 1`
- **AND** when the time for the drain ends, the gateway closes every connection, also of calls that wait or run

#### Scenario: Home sends a call to a busy gateway

- **WHEN** a change that a person makes in Home waits for nearly ten seconds and the cell then makes it within five seconds
- **THEN** Home reports the change as made
- **AND** Home sends a call that the gateway refused no second time

### Requirement: The gateway reads the login of a memory call again after a wait

After an MCP call has waited for a slot, or was held for its cell, the gateway SHALL read its login again before it sends the call to the cell.
A call whose login has ended SHALL get the answer of an unknown login, and the cell SHALL NOT receive it.

#### Scenario: The owner disconnects an app while its call waits

- **WHEN** a call waits for a slot, its login ends, and a slot becomes free
- **THEN** the gateway answers 401 with its challenge, and the slot is free for the next call

#### Scenario: The login ends while the cell starts again

- **WHEN** a call is held for its cell, its login ends, and the cell accepts connections
- **THEN** the gateway answers 401, and the cell does not receive the call

#### Scenario: A call starts at once

- **WHEN** a slot is free when a call arrives, and its cell accepts it
- **THEN** the gateway reads the login once

#### Scenario: The memory moves while its call waits for a slot

- **WHEN** a call waits for a slot and its memory moves to another cell
- **THEN** the gateway sends the call to the new cell

#### Scenario: The memory moves or stops while its call is held

- **WHEN** a call is held for its cell, and the second read names another cell or a cell that neither runs nor is read-only
- **THEN** the gateway answers 503 `CELL_NOT_READY` with `Retry-After`, and no cell receives the call

### Requirement: The gateway reads the login of every other waiting call again

After an upload, a discovery call or an import recipient request has waited for a slot, the gateway SHALL read its login again before it sends the call on. It SHALL apply the same checks of the cell's state as before the wait.

#### Scenario: The owner disconnects an app while its upload waits

- **WHEN** an upload waits for a slot, its login ends, and a slot becomes free
- **THEN** the gateway refuses the upload, no byte reaches the cell, and the slot is free for the next call

#### Scenario: The login ends while the bytes of an upload stream

- **WHEN** an upload's login ends after its bytes started to go to the cell
- **THEN** the caller gets no handle, and the cell may have kept the file

### Requirement: The gateway checks again that the caller of a large call is there

The gateway reads no body while a call waits. So it can see that a caller left only while the unread part of the body fits into the buffers of the connection. Before it sends a call to the cell whose body of at most 1 MiB arrives within five seconds, it SHALL read the body and check again that the caller is there.

#### Scenario: A caller with a large body leaves while its call waits

- **WHEN** the caller of a waiting call has sent a body of several hundred kilobytes, and at most 1 MiB, and disconnects
- **THEN** the call can stay in the line until it has a slot or its wait ends
- **AND** when it gets a slot, the gateway reads the body, sees that the caller left and gives the slot back
- **AND** the cell never receives the call

#### Scenario: The body goes to the cell unread

- **WHEN** the caller of a waiting upload, or of a call above 1 MiB, disconnects
- **THEN** the gateway may see this only while it sends the body to the cell, and ends its request to the cell then
- **AND** a cell that has the complete body by then may have carried it out

### Requirement: Waiting calls start in a fair order

The waiting calls of one app SHALL start in order of arrival. A freed slot SHALL go to the waiting tenant with the fewest running calls that is below its own limits, and among equals to the one whose turn is next.
At most eight calls per tenant SHALL wait. When 32 calls of the process wait, only a tenant with no waiting call SHALL join them, with one call. At most 64 calls of the process SHALL wait, as many as the server has places.

#### Scenario: One tenant has too many calls

- **WHEN** eight calls of a tenant wait and the tenant sends another
- **THEN** the gateway refuses the new call at once with HTTP 429 and `Retry-After: 1`
- **AND** a call from a tenant below its limits still starts while the process has a free slot

#### Scenario: A few tenants fill the line

- **WHEN** four tenants have eight waiting calls each and a fifth tenant with no waiting call sends one
- **THEN** the call of the fifth tenant waits for a slot
- **AND** a second call of the fifth tenant that finds no free slot is refused at once

#### Scenario: A tenant with no running call waits

- **WHEN** a tenant with seven running calls and a tenant with none wait, and a slot becomes free
- **THEN** the tenant with no running call gets it, also if it came later

#### Scenario: Two tenants with equally many running calls wait

- **WHEN** slots become free one after the other
- **THEN** the gateway starts one call of each tenant in turn
- **AND** it passes over a tenant that is still at a limit of its own

### Requirement: A refused call says that it can be sent again

The body of a slot refusal SHALL contain a `message`. The message SHALL say that the memory is busy with other calls, that this call did not run and that it can be sent again.

#### Scenario: A person's assistant reads the refusal

- **WHEN** a call gets no slot
- **THEN** the JSON body has `error` with `RATE_LIMITED` and the `message`

#### Scenario: A rate limit refuses a call

- **WHEN** a caller is above a rate limit
- **THEN** the body has `error` and no `message`

### Requirement: The server has places for requests whose customer it does not know yet

The server SHALL have 64 places for all customers together. A request to a route that looks up a caller SHALL take a place when it arrives. It SHALL give the place back once and for good: when a pool counts the request, when it starts to wait for a shared slot, or when its work ends.
A request whose caller left SHALL keep its place until the lookup that it started has ended.
The server SHALL answer HTTP 503 with `Retry-After: 1` while it has no free place.

#### Scenario: All shared slots of the process are taken

- **WHEN** calls take all slots of the pool and another customer sends a call
- **THEN** the server accepts that call, and it waits for a shared slot

#### Scenario: The server has no free place

- **WHEN** a request arrives while every place in the server is taken
- **THEN** the server returns HTTP 503 with `Retry-After: 1` before it looks up the login

#### Scenario: Callers leave during slow lookups

- **WHEN** 64 requests wait for their lookups and some of their callers leave
- **THEN** a new request from any customer receives HTTP 503 and starts no lookup
- **AND** the server takes a new request when one of those lookups has ended

#### Scenario: A reply has no body

- **WHEN** the gateway answers calls without a body and their connections close
- **THEN** each call gives back one place in the server, and the server's limit still holds

### Requirement: A request of an upload link gets its contract's answer from the server

A request of an upload link SHALL get its contract's answer instead of the server's own, when the server has no free place, while it drains, and when the request waits behind an earlier reply on its connection.

#### Scenario: A person sends a file while the server is full

- **WHEN** the page of an upload link sends a file and the server has no free place
- **THEN** the answer is `busy` with the contract's sentence, and the page offers the send again

### Requirement: An operator can read why the gateway refused calls

The gateway SHALL count the calls that it refused, by the limit that they met: app, tenant, process pool, waiting calls of the tenant, waiting calls of the process, or places in the server. It SHALL also count the calls that waited and the calls that waited and then started.
The readiness answer SHALL contain these counts and the time at which they started.
The counts SHALL name no tenant, app or person.

#### Scenario: An operator looks for the cause of refusals

- **WHEN** the gateway refused calls and an operator reads the readiness answer inside the cluster
- **THEN** the answer shows how many calls each limit refused since the process started

#### Scenario: Another part of the gateway refuses a request

- **WHEN** the pool for ticket downloads or upload sessions, the hold or a drain refuses a request
- **THEN** the counts stay as they are

### Requirement: The gateway bounds the time to receive an MCP body

The gateway SHALL allow 120 seconds in total from the start of an MCP request to receive its body, including inspection and forwarding.
The deadline SHALL end when the complete body has arrived, read or not, or when the gateway starts its reply.
If the deadline expires, the gateway SHALL return HTTP 408 with `REQUEST_BODY_UNAVAILABLE`, close the connection, abort any upstream request, and stop reading the body. The slot and the place SHALL return when a lookup that still runs has ended.

#### Scenario: Inspection gives way to streaming

- **WHEN** inspection stops after five seconds and bytes still arrive at the 120-second deadline
- **THEN** the gateway ends the request at that deadline even if it just received a byte

#### Scenario: The cell replies early

- **WHEN** the gateway starts to relay the cell's reply before it receives the complete MCP body
- **THEN** the body deadline leaves the reply stream open

#### Scenario: A lookup is slow while the body is incomplete

- **WHEN** the deadline expires while the gateway still waits for a lookup
- **THEN** the client receives HTTP 408 at once
- **AND** its place in the server is free when the lookup has ended

#### Scenario: A tool takes longer than the body deadline

- **WHEN** the body arrives in time and the cell takes more than 120 seconds to reply
- **THEN** the body deadline leaves the call and its reply stream open

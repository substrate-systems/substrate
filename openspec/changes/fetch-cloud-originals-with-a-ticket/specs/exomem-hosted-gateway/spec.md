## ADDED Requirements

### Requirement: The gateway sends a download ticket key with an MCP request

The gateway SHALL add the download ticket key header to each `/mcp` request that it forwards for an OAuth login to a cell with uploads on. The Evermatter change `fetch-cloud-originals-with-a-ticket` defines the header in its design, "Wire contract". The gateway SHALL make the key with a secret that no other service holds. It SHALL NOT send the header for a service credential, and SHALL NOT log it. A failure to make the header SHALL omit that header only.

#### Scenario: An OAuth login calls a tool

- **WHEN** an OAuth login calls a cell with uploads on
- **THEN** the forwarded request carries the key header for that login's tenant, cell, grant and token family

#### Scenario: A service credential calls a tool

- **WHEN** a service credential calls a cell
- **THEN** the forwarded request carries no key header

#### Scenario: The header cannot be made

- **WHEN** the gateway fails to make the key header
- **THEN** it forwards the request with its origin proof and its route capsule, and without the key header

#### Scenario: A caller sends the header

- **WHEN** a caller's request carries the header under either spelling
- **THEN** the gateway answers 400, and no request reaches a cell

### Requirement: The gateway checks an agent ticket before any lookup

The gateway SHALL verify an agent ticket's shape, expiry and binding to the exact path before any login lookup or cell request. A refusal SHALL be 401 `DOWNLOAD_TICKET_INVALID`, which does not say which check failed. The gateway SHALL keep no state for the ticket and SHALL NOT log it.

#### Scenario: A valid agent ticket

- **WHEN** a request carries the ticket and the path of the shared fixture, inside the ticket's life and with a current login
- **THEN** the gateway serves the original, and a second request with the same ticket is served too

#### Scenario: A forged, altered, expired or moved ticket

- **WHEN** an agent ticket is forged, altered, expired, or presented for another path
- **THEN** the gateway answers 401 without a login lookup or a cell request

### Requirement: An agent ticket lives only as long as its login

After an agent ticket verifies, the gateway SHALL require that its login is current and that the login's tenant and cell equal the ticket's. It SHALL accept the login of any client, not only the owner's first-party login. A refusal SHALL be 401 `DOWNLOAD_TICKET_INVALID`.

#### Scenario: A third-party login's ticket is admitted

- **WHEN** a valid agent ticket belongs to a current login of a third-party client
- **THEN** the gateway serves the original

#### Scenario: The person disconnects the app

- **WHEN** the login ends inside the ticket's life
- **THEN** the gateway answers 401 on the next request and does not contact the cell

#### Scenario: The ticket names another tenant or cell

- **WHEN** the current login's tenant or cell differs from the ticket's
- **THEN** the gateway answers 401 and does not contact the cell

### Requirement: An agent ticket passes the browser ticket's per-request checks

After an agent ticket verifies, the gateway SHALL check in this order: the cell has uploads on, the rate limit, the media pool, the live login, the cell's state.
The gateway SHALL allow each customer four agent downloads and four browser downloads at once in the media pool, and SHALL count the rate limit of each kind on its own.

#### Scenario: The cell has uploads off

- **WHEN** a valid agent ticket names a cell whose uploads are off
- **THEN** the gateway answers 404 `NOT_FOUND` with no login lookup

#### Scenario: The media pool is full for an agent

- **WHEN** a valid agent ticket arrives while every media slot is held
- **THEN** the gateway answers 429 with `Retry-After` and makes no login lookup

#### Scenario: Agents hold all their slots

- **WHEN** a customer's agents hold four downloads and media slots are free
- **THEN** a fifth agent download gets 429 with `Retry-After`
- **AND** a browser ticket of the same customer is still served

### Requirement: Each download credential works only in its own place

The gateway SHALL read an agent ticket only from the `Authorization` header of `GET /download`, and a browser ticket only from that route's `ticket` query value.

#### Scenario: An agent ticket on another route

- **WHEN** an agent ticket is sent to `/mcp` or `/upload`
- **THEN** the gateway refuses the request and does not contact the cell

#### Scenario: The tickets change places

- **WHEN** an agent ticket is sent as the `ticket` query value, or a browser ticket in the `Authorization` header
- **THEN** the gateway answers 401 and does not contact the cell

## MODIFIED Requirements

### Requirement: The gateway serves an exact original to its owner's OAuth token

The gateway SHALL serve `GET /download?path=` on selected Cloud cells to a valid OAuth access token for the Cloud resource, to a browser ticket or to an agent ticket, and to nothing else.
It SHALL refuse a missing, invalid, revoked or expired token, or a login that is no longer current, with 401 before it contacts the cell.
It SHALL sign a fresh origin proof for each GET, with `purpose` `download` and `target_sha256` over the UTF-8 path, and forward the cell bearer and any `Range`.
It SHALL stream the cell's answer without buffering, relay only the content, range, disposition and `X-Exomem-*` headers, set `Cache-Control: no-store`, and never follow a redirect.
It SHALL bound each download: once the response headers are written it SHALL destroy a response that makes no write progress for `EXOMEM_GATEWAY_DOWNLOAD_IDLE_MS` (default 60000 ms), and SHALL end the cell fetch and the stream after `EXOMEM_GATEWAY_DOWNLOAD_TOTAL_MS` (default 900000 ms), which also covers the wait for the cell before the headers.
Ending a download SHALL release its gateway in-flight slot and its Cloud concurrency slot.

#### Scenario: A token is not valid

- **WHEN** a download request carries no token, or a bad, revoked or expired one
- **THEN** the gateway answers 401
- **AND** it does not contact the cell

#### Scenario: An owner requests a byte range

- **WHEN** a valid token requests a path with a `Range` header
- **THEN** the cell receives that range with a proof bound to the path
- **AND** the caller receives the cell's 206 and its range headers

#### Scenario: The cell answers with a redirect

- **WHEN** the cell answers a download with a 3xx status
- **THEN** the gateway does not follow it and answers 502

#### Scenario: A client stops reading a download

- **WHEN** a client opens a download and reads no more of the response for longer than the idle bound
- **THEN** the gateway destroys the response
- **AND** both slots return, so the next request from the same owner is admitted

### Requirement: The gateway accepts a download ticket on GET /download only and keeps its per-request checks

The gateway SHALL accept a browser ticket or an agent ticket on `GET /download` as an alternative to the OAuth bearer. It SHALL refuse a request that carries the `ticket` query value and an `Authorization` header. It SHALL verify the ticket before any login lookup or cell request, then apply the rate limit, concurrency slot, login revocation and block checks, tenant deletion check and cell state check of the OAuth route. It SHALL refuse the ticket on `/mcp`, `/upload` and every other path, and SHALL NOT log it.

#### Scenario: An invalid or expired ticket

- **WHEN** a ticket is expired, minted for another path, altered, or signed with another key
- **THEN** the gateway answers 401 without a login lookup or a cell request

#### Scenario: The grant or the account ends inside the ticket's life

- **WHEN** the ticket's grant is revoked, the tenant is deleting, the cell is deleted, or the owner is blocked
- **THEN** the gateway refuses the ticket on the next request

#### Scenario: The ticket is presented to another route

- **WHEN** a download ticket is sent to `/mcp` or `/upload`
- **THEN** the gateway does not read it as a credential

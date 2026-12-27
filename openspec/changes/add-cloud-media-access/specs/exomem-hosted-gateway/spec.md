## ADDED Requirements

### Requirement: A signed-in owner downloads a stored original through a ticket

A signed-in owner session SHALL obtain a download ticket only for the serving cell that the session resolves to, never one named by the request. The ticket SHALL bind the tenant, cell, owner grant and login family, and exact path with the purpose `download`. It SHALL live for the configured ticket life, 15 minutes by default and at most 24 hours, and serve any number of Range requests for that path inside its life. The app SHALL answer 302 to the gateway and SHALL NOT carry the media bytes.

#### Scenario: The owner follows a link to a stored original

- **WHEN** a signed-in owner opens the download route for a stored original
- **THEN** the app answers 302 to the gateway's download address with a ticket
- **AND** the gateway answers each Range request with 206 and the cell's Content-Range

#### Scenario: A session cannot reach another tenant's cell or path

- **WHEN** a request carries another `cell_id` or `tenant_id`, or a ticket is presented for a different path
- **THEN** the app resolves the cell from the session alone
- **AND** the gateway refuses the ticket before it contacts a cell

#### Scenario: No session or a reviewer session

- **WHEN** the request has no session or belongs to a reviewer session
- **THEN** the app answers 302 to sign-in on the sign-in origin for a request that has no session and carries `Sec-Fetch-Mode: navigate`, 401 for any other request without a session — including one whose browser sent no fetch metadata — and 403 for a reviewer session, and mints no ticket

### Requirement: The app admits a link from another origin only as a navigation

The app SHALL admit a cross-site or same-site request to the download route only when its fetch metadata names a navigation to a document. It SHALL refuse every other request from another origin, and SHALL write no grant for a refused request.

#### Scenario: The owner follows a link from a web client

- **WHEN** the owner follows a link on another site or another subdomain, and the request is a navigation to a document
- **THEN** the app answers 302 with a ticket

#### Scenario: Another site loads the route in the background

- **WHEN** a cross-site or same-site request is a fetch, an image, a script or a frame
- **THEN** the app answers 403 and mints no ticket

### Requirement: The ticket lives on the owner's grant, not on the browser session

A ticket SHALL stay valid until it expires after the owner signs out or the owner's browser sessions are revoked. The operator's revocation of the owner's first-party grant, a blocked owner, a deleting tenant or a deleted cell SHALL end it earlier. The app SHALL sign a ticket only against a login family that outlives the ticket.

#### Scenario: The owner signs out while a download starts

- **WHEN** the owner signs out, and a request then reaches the gateway with the issued ticket inside its life
- **THEN** the gateway answers 206

#### Scenario: The operator revokes the grant

- **WHEN** an operator revokes the owner's first-party grant
- **THEN** the gateway refuses the ticket on the next request

### Requirement: The gateway accepts a download ticket on GET /download only and keeps its per-request checks

The gateway SHALL accept a ticket on `GET /download` as an alternative to the OAuth bearer and SHALL refuse a request that carries both. It SHALL verify the ticket before any login lookup or cell request, then apply the rate limit, concurrency slot, login revocation and block checks, tenant deletion check and cell state check of the OAuth route. It SHALL refuse the ticket on `/mcp`, `/upload` and every other path, and SHALL NOT log it.

#### Scenario: An invalid or expired ticket

- **WHEN** a ticket is expired, minted for another path, altered, or signed with another key
- **THEN** the gateway answers 401 without a login lookup or a cell request

#### Scenario: The grant or the account ends inside the ticket's life

- **WHEN** an operator revokes the owner's first-party grant, the tenant is deleting, the cell is deleted, or the owner is blocked
- **THEN** the gateway refuses the ticket on the next request

#### Scenario: The ticket is presented to another route

- **WHEN** a download ticket is sent to `/mcp` or `/upload`
- **THEN** the gateway does not read it as a credential

### Requirement: Media downloads have their own concurrency pool

The gateway SHALL give media downloads a per-process pool of their own, set by `EXOMEM_GATEWAY_MAX_MEDIA_DOWNLOADS` with a default of 16. It SHALL give the browser at most four of these slots per tenant, and SHALL answer 429 with a Retry-After header when the pool is full. A full media pool SHALL NOT refuse an MCP call.

#### Scenario: The media pool is full

- **WHEN** every media slot is held by a stream and another download arrives
- **THEN** the gateway answers 429 with Retry-After
- **AND** an MCP call from the same process is still served

### Requirement: A ticket response is hardened for the browser

The gateway SHALL send `x-content-type-options: nosniff`, `referrer-policy: no-referrer` and `content-security-policy: sandbox` on every response to a ticket request. It SHALL force `content-disposition: attachment` unless the cell's content type is audio or video.

#### Scenario: A stored page is downloaded

- **WHEN** the cell serves an HTML original to a ticket request
- **THEN** the gateway answers with `content-disposition: attachment` and the sandbox policy

### Requirement: The download route answers where sign-in serves

The app SHALL answer 307 to the same path and query on the origin where sign-in serves — the configured public base origin, never the product site's own while the two differ — when a request to the download route arrives on any other host, before any other check. The session cookie is host-only there, and a link in a chat history outlives a host move.

#### Scenario: A stored link opens on another host

- **WHEN** a request reaches the download route on a host that is not the sign-in origin's host
- **THEN** the app answers 307 to the same path and query on the origin where sign-in serves

### Requirement: The cell learns the person-facing origin from the gateway

The gateway SHALL set `x-exomem-app-origin` to the person-facing origin on every MCP request it forwards to a cell, so the cell can name it in the person-facing links its replies carry. It SHALL refuse a request whose caller sent a header under that name.

#### Scenario: The gateway sets the person-facing origin for the cell

- **WHEN** the gateway forwards an MCP request to a cell
- **THEN** it sets `x-exomem-app-origin` to the configured person-facing origin

#### Scenario: A caller's copy of the header is refused

- **WHEN** a request to the gateway carries `x-exomem-app-origin`
- **THEN** the gateway refuses it with 400 and no request reaches a cell

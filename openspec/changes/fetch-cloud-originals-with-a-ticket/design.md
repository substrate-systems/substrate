## Context

The wire contract is in the Evermatter repository, in `openspec/changes/fetch-cloud-originals-with-a-ticket/design.md`, section "Wire contract". It fixes the header, the payload, the key, the ticket, the order of checks, the errors and the lifetimes. That design also holds the threat analysis, the half-deployed states and the undo. When this text and that design differ, that design wins.

## Decisions

### D1. The gateway makes the ticket key with its artifact signing key

Only the gateway holds `EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY`. The web app also holds `EXOMEM_CONTROL_PLANE_KEY`, and only the gateway should make the ticket key. The cell makes each ticket with that key. The Evermatter design, D1, compares the choices.

### D2. The key header has its own failure path

`proxyToCell` signs the origin proof and the route capsule in one step, and a failure there drops both. The key header is made apart from them. A failure omits only the key header, so an upload or a save never fails because of this feature. The gateway makes a new header when it signs the proof again for a retry.

### D3. The ticket's prefix picks the check

`GET /download` looks at the bearer's prefix before it reads the bearer as an OAuth token. A bearer with the agent ticket's prefix never reaches the OAuth lookup. No other route knows the prefix, so their existing refusals apply.

### D4. After admission, one path serves both tickets

`serveDownloadForLogin` already checks, in this order, that the cell has uploads on (404 `NOT_FOUND`), the rate limit, the media pool, the live login with its tenant and cell, and the cell's state. Then it relays. These are steps 7 to 11 of the contract, so the order does not change. The agent ticket uses it with the browser ticket's settings, except two:

- **Login.** A browser ticket needs the owner's first-party login. An agent ticket admits the login of any client, because an agent's login is a third-party login.
- **Budget.** Each kind has its own four slots and its own rate limit per customer. So a customer's agents never take the browser's four slots. All of a customer's apps share the four agent slots: one app that holds them makes the others wait, and the reply says when to retry. A customer can hold eight media slots, half of the default sixteen, as in the shared pool. The process limit still applies to all customers together.

 The flag that is now named for the browser gets a name that fits both tickets. The response keeps the browser ticket's safety headers, which do an agent no harm.

### D5. The agent ticket has no stored row

`lock-cloud-identity-rows-and-record-issuance` requires a stored row for the ticket that the web app signs. The gateway makes the agent's ticket key itself, after it has authenticated a bearer. It needs no row, like the upload capsule. That change's requirement says "a ticket", so its text now names the browser ticket.

## Undo

Roll the gateway back. It sends no key header and answers 401 to an open ticket. No data or secret changes.

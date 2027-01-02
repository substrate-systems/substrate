## Why

Each customer can use up to half of the shared slots in a gateway process across all their apps.

A page or an assistant often sends several calls at once. The gateway refused the fifth call of an app at once. The two AI apps that were measured did not repeat a call that got a 503, so the person lost that answer. Most calls end soon, so a call that waits for a short time usually gets its slot. A call beside four calls that each outlast the wait is still refused.

## What Changes

- Let a call that finds no free slot wait for ten seconds at most, the time of its login lookup included. Import recipient requests keep their three seconds for the whole answer. The shortest time limit among the measured apps is 60 seconds. A hold of 40 seconds, a wait of ten seconds and the cell's own answer still fit in it.
- Start the calls of one app in order of arrival. Give a freed slot to the waiting customer with the fewest running calls, and among equals to the one whose turn is next. At most eight calls per customer wait. When 32 calls of the process wait, only a customer with no waiting call can join them, so a few customers cannot shut out another. At most 64 calls wait, as many as the server has places.
- Keep four slots per app, eight per customer and sixteen per process. One person often has two apps at work, and the second must get a slot at once while the first sends many calls and the process has a free slot.
- Give the server 64 places for requests whose customer it does not know yet, for all customers together. A request gives its place back for good when a pool counts it, or when it ends. A request whose caller left keeps its place until its lookup has ended. So the places also limit the lookups, and callers who connect and leave cannot start lookups without end. The gateway ends a query after ten seconds, so a lookup that never ends keeps no place or slot for good. The web application's queries keep their present behaviour.
- Keep the slot of a call, as of a download today, until a lookup that runs in it has ended, also when the caller leaves. The lookups after the login then stay within the slots.
- Tell the caller of a refused call, in `message`, that the memory is busy, that the call did not run and that it can be sent again.
- Count refused calls by the limit that they met, and show the counts on the readiness answer. An operator can then see which limit to change. The platform publishes no route to that answer.
- Let `EXOMEM_GATEWAY_MAX_INFLIGHT` name the number of calls per process, from 16 to 64. The default stays 16. Any other value now stops the gateway at start. Below 16, one customer's eight slots would be more than half. At 64, the gateway keeps at most 64 bodies of running calls and those of the waiting and held calls in memory, each of at most 1 MiB. `EXOMEM_CLOUD_HOLD_MAX` bounds both together, and the platform sets it to 32.
- Send each call of Home to the gateway once. Home repeated a refused call itself before. Its time limits for a call now include the gateway's wait, and the limits of the browser and of the routes are longer than those. Home then does not report a change as failed while the cell makes it, if the cell answers within the time that Home gave it before this change.
- Give clients 120 seconds in total to send an MCP request body. Ordinary calls are well below the 1 MiB inspection limit. The gateway streams larger bodies, and files use the upload route. At about 70 kbit/s, 1 MiB takes 120 seconds. Leave the time for tool calls and replies unchanged.

## Capabilities

### Modified Capabilities

- `exomem-hosted-gateway` limits concurrent calls per customer, lets a call wait for a slot, and limits the time to receive an MCP body.

## Impact

The shared pool returns HTTP 429 with `RATE_LIMITED` and a `message` when a call gets no slot in time, or at once when too many calls wait. The server returns HTTP 503 when it has no free place or drains. These replies include `Retry-After: 1`. A 429 from a rate limit stays as it is, without `message`. The server's 503 has no `Retry-After` when the request waited behind an earlier reply on its connection, or when the gateway itself failed.

A call can take up to ten seconds longer than before, where it was refused before. Every route of the shared pool that looks up the login before the wait looks it up again after it: MCP, discovery, import recipients and uploads. A login that ends during the wait therefore starts no call. Downloads look up the login only after the wait. An MCP call that was held for its cell looks it up again too. When its memory moved to another cell or stopped during the hold, the gateway answers 503 `CELL_NOT_READY` with `Retry-After`, and the caller sends the call again.

A held call keeps its place among the held calls until it has a slot. A drain gives calls 25 seconds to end. Then the gateway closes every connection, also those of calls that wait or run.

Every limit holds in one process. During a release two processes run side by side for a moment, so a customer can have twice as many slots then.

Two customers with eight long calls each can still fill the pool of sixteen. Calls of other customers are then refused after the wait. A setting of eight times the number of customer servers, up to 64, rules this out for up to eight customer servers.

The gateway returns HTTP 408 if the MCP body deadline expires. Ticket downloads and upload sessions keep their own pools, where a customer's browser has four download slots and all of the customer's agents share four more.

Known gap, not changed here: an MCP reply that its client does not read keeps its slot until the connection closes. Eight of them take all of a customer's slots. The gateway does not check for unsent bytes yet.

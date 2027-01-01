## Why

Each customer can use up to half of the shared slots in a gateway process across all their apps.

A page or an assistant often sends five or six calls at once. The gateway refused the fifth at once, and an assistant that does not repeat a refused call lost that answer. Most calls end soon, so a short wait answers all of them.

## What Changes

- Let a call that finds no free slot wait for three seconds at most. A waiting call gives its place in the server back, and the gateway has not read a new call's body yet, so the wait costs little. Calls of one app start in order of arrival, and customers take turns. At most eight calls per customer and 32 per process wait.
- Count refused calls by the limit that they met, and show the counts on the readiness answer. An operator can then see which limit to change.
- Give the server 32 more places than the pool has slots. With as many places as slots, running calls filled the server. It then refused the calls of other customers at the door, before they could wait.
- Keep the number of sign-in lookups at once as it was, one for each slot of the pool. More places would otherwise start more lookups at the database. The other requests wait for their turn, and that wait counts towards the same three seconds.
- Let one setting name the number of calls per process, from 16 to 64. It sizes the pool, the places in the server and the sign-in lookups together. Below 16, one customer's eight slots would be more than half. Above 64, request bodies would take too much of the gateway's memory. The default stays 16.
- Keep four slots per app and sixteen per process. Eight slots per customer let two apps use all four slots each and leave half the shared pool free for other customers. The places in the server are for all customers together, because the server counts a request before the gateway knows whose it is.
- Give clients 120 seconds in total to send an MCP request body. Ordinary calls are well below the 1 MiB inspection limit. The gateway streams larger bodies, and files use the upload route. At about 70 kbit/s, 1 MiB takes 120 seconds. Leave the time for tool calls and replies unchanged.
- Give a place in the server back when its caller leaves, and count the calls whose work still runs. New calls stop while four such leftovers run for each slot of the pool. The count is one for all customers, as the places are, because most leftovers wait in the lookup that says whose they are. While it is full, everybody's new calls get 503. Without the count, callers who connect and leave can start lookups without end and slow the database for all.

## Capabilities

### Modified Capabilities

- `exomem-hosted-gateway` limits concurrent calls per customer, lets a call wait for a slot, and limits the time to receive an MCP body.

## Impact

The shared pool returns HTTP 429 with `RATE_LIMITED` when a call gets no slot within three seconds, or at once when too many calls wait. The server returns HTTP 503 when it has no free place, when it is at its limit of leftovers, or when a request gets no turn for its sign-in lookup within three seconds. Both replies include `Retry-After: 1`. A 429 from a rate limit stays as it is.

A call can take up to three seconds longer than before, where it was refused before. For MCP, discovery and import recipients, the gateway looks up the login before the wait. A login that ends during the wait can therefore still start that one call. An MCP call that is held for its cell already has the same window, and it lasts longer. Uploads and downloads look up the login again after the wait.

The gateway returns HTTP 408 if the MCP body deadline expires. Ticket downloads and upload sessions keep their own pools, where a customer's browser has four download slots and all of the customer's agents share four more.

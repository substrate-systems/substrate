## Why

Each customer can use up to half of the shared slots in a gateway process across all their apps.

## What Changes

- Keep four slots per app and sixteen per process. Eight slots per customer let two apps use all four slots each and leave half the shared pool free for other customers. The server's own process limit applies to all customers together, and it counts a call before the gateway knows whose it is.
- Give clients 120 seconds in total to send an MCP request body. Ordinary calls are well below the 1 MiB inspection limit. The gateway streams larger bodies, and files use the upload route. At about 70 kbit/s, 1 MiB takes 120 seconds. Leave the time for tool calls and replies unchanged.
- Give a server slot back when its caller leaves, and count the calls whose work still runs. New calls stop while four such leftovers run for each server slot. The count is one for all customers, as the process limit is, because most leftovers wait in the lookup that says whose they are. While it is full, everybody's new calls get 503. Without the count, callers who connect and leave can start lookups without end and slow the database for all.

## Capabilities

### Modified Capabilities

- `exomem-hosted-gateway` limits concurrent calls per customer and the time to receive an MCP body.

## Impact

The shared pool returns HTTP 429 with `RATE_LIMITED` when a call exceeds a slot limit. If the server reaches its process limit first, or its limit of leftovers, it returns HTTP 503. The caller may retry after either reply. Neither reply includes `Retry-After`.

The gateway returns HTTP 408 if the MCP body deadline expires. Ticket downloads and upload sessions keep their own pools, where a customer's browser has four download slots and all of the customer's agents share four more.

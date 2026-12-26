## Why

A customer with several apps can use every shared slot in a gateway process. An unfinished MCP request can keep a slot while the gateway waits for more bytes.

## What Changes

- Share eight slots per customer across all apps. Keep four slots per app and sixteen per process.
- Give clients 30 seconds to send an MCP request body. Leave the time for tool calls and replies unchanged.

## Capabilities

### Modified Capabilities

- `exomem-hosted-gateway` limits concurrent calls per customer and the time to receive an MCP body.

## Impact

The Cloud gateway can return HTTP 429 for a busy customer and HTTP 408 for an incomplete MCP body. Ticket downloads and upload sessions keep their own pools.

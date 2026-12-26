## 1. Share gateway slots per customer

- [x] 1.1 Test concurrent apps, a second tenant, slot release and retries after a hold.
- [x] 1.2 Count each shared call against the app and the tenant.

## 2. Bound the time to receive an MCP body

- [x] 2.1 Test stalled bodies with and without inspection, long calls and slow replies.
- [x] 2.2 Stop incomplete requests after 30 seconds and return the slot.

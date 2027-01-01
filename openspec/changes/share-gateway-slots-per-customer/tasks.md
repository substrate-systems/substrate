## 1. Share gateway slots per customer

- [x] 1.1 Test concurrent apps, a second tenant, slot release and retries after a hold.
- [x] 1.2 Count each shared call against the app and the tenant.

## 2. Bound the time to receive an MCP body

- [x] 2.1 Test over HTTP: an incomplete body, one that waits for admission, a complete body with a long call, and an early reply.
- [x] 2.2 Stop incomplete requests after 120 seconds, answer 408 and return the slots, unless the reply has already started.

## 3. Bound the work of callers who left

- [x] 3.1 Refuse new requests while too many abandoned lookups still run, and test that the gateway serves again after them.
- [x] 3.2 Keep a download's slot until its login lookup ends, and give each server slot back once.

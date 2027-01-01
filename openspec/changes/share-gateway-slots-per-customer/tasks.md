## 1. Share gateway slots per customer

- [x] 1.1 Test concurrent apps, a second tenant, slot release and retries after a hold.
- [x] 1.2 Count each shared call against the app and the tenant.

## 2. Bound the time to receive an MCP body

- [x] 2.1 Test over HTTP: an incomplete body, one that waits for admission, a complete body with a long call, and an early reply.
- [x] 2.2 Stop incomplete requests after 120 seconds, answer 408 and return the slots, unless the reply has already started.

## 3. Bound the work of callers who left

- [x] 3.1 Refuse new requests while too many abandoned lookups still run, and test that the gateway serves again after them.
- [x] 3.2 Keep a download's slot until its login lookup ends, and give each place in the server back once.

## 4. Let a call wait for a slot

- [x] 4.1 Test the wait: its order and turns, its end after three seconds, a caller who leaves, errors, a drain, and the place in the server while a call waits.
- [x] 4.2 Let all routes of the shared pool wait, also after a hold, and answer `Retry-After: 1` when a call gets no slot.
- [x] 4.3 Size the server and the shared pool with one setting, and show the counts of refused and waiting calls on the readiness answer.
- [x] 4.4 Give the server places for the calls that wait, keep the limit on sign-in lookups, and test 40 callers of five customers at once over HTTP with the default numbers.
- [ ] 4.5 After the release, read the counts on the running gateway and decide the number of calls per process.

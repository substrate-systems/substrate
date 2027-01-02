## 1. Share gateway slots per customer

- [x] 1.1 Test concurrent apps, a second tenant, slot release and retries after a hold.
- [x] 1.2 Count each shared call against the app and the tenant.

## 2. Bound the time to receive an MCP body

- [x] 2.1 Test over HTTP: an incomplete body, one that waits for admission, a complete body with a long call, and an early reply.
- [x] 2.2 Stop incomplete requests after 120 seconds, answer 408 and return the slots, unless the reply has already started.

## 3. Bound the work of callers who left

- [x] 3.1 Keep the place, or the slot, of a caller who left until the lookup that it started has ended. Test that 64 such lookups refuse the next request and that the gateway serves again after one ends.
- [x] 3.2 End a handler that still reads the body when the gateway has answered 408.
- [x] 3.3 Let an import recipient request of a caller who left end only when its database lookup has ended, and test that a caller who is still there gets the answer at the deadline.
- [x] 3.4 End a query of the gateway's shared pool after ten seconds. Test that the limit closes the connection, and that a process that sets no limit has none.
- [x] 3.5 After a body of at most 1 MiB is read, check again that the caller is there. Test over HTTP that the cell never receives a large call whose caller left while it waited.
- [x] 3.6 Cancel a reply that the gateway cannot send, and test it.

## 4. Let a call wait for a slot

- [x] 4.1 Test the wait: its order, its end after ten seconds with the lookup included, a caller who leaves, errors and a drain.
- [x] 4.2 Let all routes of the shared pool wait, also after a hold, and answer `Retry-After: 1` and a `message` when a call gets no slot.
- [x] 4.3 Give a freed slot to the waiting customer with the fewest running calls, and test that one with no running call starts before one with seven.
- [x] 4.4 Give the server 64 places for requests whose customer it does not know yet, and test 40 callers of five customers at once over HTTP with the default numbers.
- [ ] 4.5 Render `EXOMEM_GATEWAY_MAX_INFLIGHT` from the platform chart, in the platform chart's next change.
- [ ] 4.6 One day after the release, the operator reads the counts on the running gateway. When `pool` is not zero, the number of calls per process goes up to eight times the number of customer servers, at most 64.
- [x] 4.7 Let a customer with no waiting call join a full line, up to 64 waiting calls, and test that it starts before those who filled the line.
- [x] 4.8 Read the login of an MCP call again after a wait for a slot and after a hold, and test that an ended login reaches no cell and keeps no slot.
- [x] 4.9 Do the same for an upload, a discovery call and an import recipient request after a wait for a slot, and refuse a held call whose memory moved or stopped. Verify in `cloud-wait-login.test.ts`.

## 5. Let Home wait as long as the gateway does

- [x] 5.1 Remove Home's own retry, and test that a read that is refused once is sent once and shown as unavailable.
- [x] 5.2 Add the gateway's wait to the time limits of Home's calls, and test a change that waits nearly the whole time and is reported as made.
- [x] 5.3 Make the limits of the browser and of the routes longer than the calls inside them, and test the numbers.

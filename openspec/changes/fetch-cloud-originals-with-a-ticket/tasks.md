One build lane does sections 1 to 4. The end-to-end check is in section 5 of the Evermatter change's tasks.

## 1. Shared contract

- [x] 1.1 Copy `infra/contracts/cloud-download-ticket-v1.json` from the Evermatter change to `contracts/`, byte for byte. Add it to `.github/quality.yml` beside the other contracts and to the drift workflow. Verify: the gateway test of 2.1 loads it, and the workflow compares it with Evermatter's copy.

## 2. Key header

- [x] 2.1 Make the header in `cloud-origin.ts`. Verify: the fixture's key and payload give the fixture's header value.
- [x] 2.2 Send it from `proxyToCell`, with its own failure path. Verify in `cloud-handler.test.ts`: an OAuth login on a cell with uploads on gets it; a service credential and a cell with uploads off do not; a failure to make it leaves the origin proof and the route capsule in place; a retry after a hold carries a new one, whose `exp` is later. That test advances the clock between the two sends, because the same second gives the same header.
- [x] 2.3 Refuse a caller's copy. Verify in `forbidden-headers.test.ts`: the header under either spelling answers 400, and no request reaches a cell.

## 3. Ticket on `/download`

- [x] 3.1 Admit the ticket by its prefix, before the OAuth check. Verify in `cloud-download.test.ts`, with a login that has `firstParty: false`: the fixture's ticket and path reach the cell with a path-bound proof, a repeat works, and the OAuth token and the browser ticket behave as before.
- [x] 3.2 Check that an invalid agent ticket gets HTTP 401 with `DOWNLOAD_TICKET_INVALID` before any login lookup or cell call. Cover an invalid signature, a one-byte payload change, expiry, excess length, another path and the control-plane key. A request that also has `?ticket=` gets HTTP 400.
- [x] 3.3 Check the live login. Verify: a revoked login, and a payload whose tenant or cell is not the login's, answer 401 with no cell call.
- [x] 3.4 Keep the credentials apart. Verify: an agent ticket on `/mcp` and `/upload`, an agent ticket in `?ticket=`, and a browser ticket in `Authorization` are each refused, with no cell call.
- [x] 3.5 Keep the order of the existing checks. Verify: a cell with uploads off answers 404 before the rate limit; a refused rate limit and a full media pool each answer 429 with no login lookup, the pool with `Retry-After`; an MCP call is still served while the pool is full; a cell that is not ready answers 503 after the login check.
- [x] 3.6 Keep the ticket and the key out of logs. Verify: neither value stands in the captured logs of a good request, a refusal and a cell failure.

## 4. Delivery

- [ ] 4.1 Run the gates: strict OpenSpec validation and the changed test files. Verify: each passes in the pull request.
- [ ] 4.2 Get a blind review and a second blind pass for credentials. Verify: no open finding.
- [ ] 4.3 Rehearse before any deployment. Run the built gateway on loopback with its own database and test keys, before a cell built from the Evermatter branch. A host alias on the container or the existing `infra/cloud-rehearsal` resolves the cell's in-cluster name; no setting that overrides the cell address is added. Verify: a third-party login's `download_files` call returns `fetch`, the packaged block gets the file with the reply's SHA-256, and the ticket answers 401 after that login is revoked.
  - Keep four agent downloads open at once for one customer. Seek in the browser with a browser ticket for the same customer. Both kinds of ticket share the customer's four media slots, so the seek gets HTTP 429 with `Retry-After`. Close one download and retry the seek. The gateway serves the requested byte range.
- [ ] 4.4 Release the gateway before any cell release that reads the header. Verify: the released gateway serves an MCP call, a browser download and an upload on the canary cell.
- [ ] 4.5 Sync the delta and archive this change after the two changes that the proposal names. Verify: strict validation passes after the archive.

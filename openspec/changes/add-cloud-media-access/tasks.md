## 1. Signed-in download

- [x] 1.1 Add the download ticket, the gateway ticket branch and the app route. Verify: the gateway ticket tests and the route integration test against PostgreSQL pass, including no session, tenant isolation, revocation, a stopped cell, cross-site refusal and admission, Range playback, a ticket that outlives its family check, and a full media pool that leaves MCP free.
- [x] 1.2 The download route answers where sign-in serves: a request on any other host answers 307 to the same path and query on the configured public base origin, never the product site's own, because the session cookie is host-only there. The route and the OAuth authorize route take that origin from one shared helper. Verify: the route's unit tests pass, including a move to the base origin while the product site serves on its own host, a signed-in request that ends on the base origin and a signed-out navigation that lands on sign-in there; the authorize route's tests keep their existing move.

## 2. Storage figures

- [x] 2.1 Add migration 0096, its guarded cellctl grant and the status read. Verify: the grants and Home status tests against PostgreSQL pass, including the CHECK refusals.
- [x] 2.2 Show the vault and media figures in Home (as "Notes" and "Media"). Verify: the Home view tests pass and the rendered card shows both figures, one unknown figure, and today's single figure.

## 3. Privacy copy

- [x] 3.1 State the media store, its standard-mode custody and the automatic purge of stored originals on the privacy page. Verify: the marketplace surface test passes and the page names no tenant-held or operator-unreadable claim and no manual deletion step.

## 4. Delivery

- [ ] 4.1 Complete independent review, the full test, typecheck and lint run, migration deployment and archive of this change. Verify: current-head CI is green and the migration applied. Release precondition: before release, confirm that the executors of `automate-cell-storage-deletion` run in production (the key custodian purge, the media edge purge and the media bucket's lifecycle rule), because the privacy page promises deletion with no manual step. This is a release check, not a code gate.
- [ ] 4.2 Redact the `ticket` query parameter from the ingress access log of the gateway's address, in the platform repository that owns the ingress. Verify: a download through the ingress leaves no ticket in the ingress access log.
- [ ] 4.3 Follow-up change: a same-origin player page that plays and seeks a stored original in the browser. The player asks the app for a new ticket when a request answers 401 or fails on the network, and it resumes at `currentTime`, so tickets stay short. A top-level link only downloads. Verify: the follow-up change names its own proof.

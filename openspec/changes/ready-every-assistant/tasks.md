## 1. Limits that count failures, not the successes of many users

- [x] 1.1 Drop the per-client authorize ceiling, key the authorize limit on the /64, raise the registration limit to 500 per 10 minutes; cite the load target in each comment
- [x] 1.2 Raise the generic client partition bound to 500,000 (migration 0107)
- [x] 1.3 Drop the gateway's per-address bucket, so a missing or wrong bearer gets its real 401, and prove the per-tenant identity limit still applies
- [x] 1.4 Keep one coarse per-network-address ceiling at the token endpoint before the form, always answer a refused credential with its real 400 or 401, and limit refresh tokens per grant, counting only a live token of the presenting client
- [x] 1.5 Admit a registration into a full generic partition by retiring the oldest unused client (migration 0109), and raise the sweep's cap to 1,000 per partition; prove a client that is connecting or was granted is never retired and concurrent registrations never exceed the bound
- [x] 1.6 Update the runbook's limits list and settings
- [x] 1.7 Answer a registration that the network address's limit refused with 429 and `Retry-After` while the lane is enabled, and the empty 404 otherwise
- [x] 1.9 Key the revocation limit by the /64 and size it as a coarse ceiling
- [x] 1.10 Admit a private-use scheme redirect for a generic client, drop redirects that are not admissible, and answer with the registered list
- [x] 1.11 Count an invitation that a code admits as redeemed, and delete `redeemCloudInvite`, which only tests called
- [ ] 1.8 Build the gateway image and roll it through Helm (ships separately from the Vercel deploy)

## 2. A refused authorize request names its check

- [x] 2.1 Carry a refusal reason on the protocol error and emit one content-free event for each refused or admitted authorize request; add the platform of an operator client and the metadata host of a CIMD client
- [x] 2.2 Prove that the client's answer is unchanged and that the event carries no client ID, redirect, state, scope text or identity

## 3. Codes for new people

- [x] 3.1 Derive the code per purpose (`sign_in`, `start`, `invitation`) from the link's token digest; keep the owner label unchanged
- [x] 3.2 Add the browser-proof digest, the attempt counter and the partial index to `exomem_invites` (migration 0108)
- [x] 3.3 Bind the browser when a start request queues a link; rebind without resetting tries on a repeat; reset tries on a new link
- [x] 3.4 Put the code in the start email and the invitation-waiting email, and in no other email
- [x] 3.5 Count the try atomically before the compare, take a failure from the daily budget per email address and the hourly budget per network address, and refuse uniformly
- [x] 3.6 Share one admission function between the link route and the code route
- [x] 3.7 Show the "Sign-in code" field on the waiting steps that wait for these emails
- [x] 3.8 Prove the try cap, the budget, the browser binding, the rotation reset, the rebind, the code of each purpose and the single use of link and code in Postgres integration tests, each red when its guard is removed
- [x] 3.9 Add the journey case: an app request with a covered invitation, the code typed in the app's window, the app connected
- [ ] 3.10 Run the journey suite in CI and record the result

## 4. Assistant redirects stay admissible

- [x] 4.1 Run the documented Perplexity, Cursor (loopback, hosted and `cursor://` callbacks), VS Code and Gemini redirects through the real admission functions
- [ ] 4.2 Add the Mistral case when a live run documents its redirect

## 5. Closure

- [ ] 5.1 After merge and release, sync the deltas into the canonical specs, fold the private-use scheme and the dropped entries into the canonical registration requirement, and archive with `openspec archive`

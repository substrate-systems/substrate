## Why

A daily proof signs in to production from an automated browser: it types a test
address, reads the emailed code from a test inbox, and checks that the code
reaches Home. The start form's Turnstile check asks that browser for a click, so
the form sends nothing and the proof cannot run. The proof needs a narrow,
operator-controlled way past the bot check that keeps every other control.

## What Changes

- Two new environment settings: `EXOMEM_SIGN_IN_PROOF_ADDRESSES` (a
  comma-separated list of test addresses) and `EXOMEM_SIGN_IN_PROOF_SECRET`.
  With either one empty or unset, behaviour is unchanged.
- `POST /api/exomem/access/start` skips the Turnstile verification when the
  typed address, normalized, is in the list and the request's
  `x-evermatter-sign-in-proof` header matches the secret in constant time. It
  records the event `access.start.challenge_exempted` at each use.
- Every rate limit stays: the per-address, per-network and per-browser start
  limits, and the code-failure limits per device and per account.
- The production sign-in proof stubs the Turnstile script in its browser and
  sends the header on the start request only.

Reused from the hosted-backup test bypass (`add-hosted-backup-test-bypass`): an
opt-in environment setting that is off when empty, one gate, an audit record at
each use, and an invalid setting that leaves the control on. It differs in two
ways: an exact address list instead of a pattern, and a secret, so knowing a
test address is not enough.

### What the control prevents, and what it costs

- The Turnstile check prevents scripted start requests that send sign-in email
  to many addresses. The exemption reopens that only for the configured test
  addresses, and only to a caller with the secret. The mail goes to the test
  inbox, which the operator owns, and the per-address limit still caps it.
- When the exemption fires wrongly, by a leaked secret, the cost is start
  requests to the test addresses, within their rate limits. The operator pays,
  in the test inbox's mail volume, and rotates the secret.
- When it fails to fire, by a missing or mismatched setting, the proof fails
  and opens its issue. No user is affected. The operator pays, in one
  investigation.

## Capabilities

### Modified Capabilities

- `exomem-hosted-access`: adds a requirement for the sign-in proof's exemption
  from the start form's bot check.

## Impact

- `src/lib/exomem-hosted/sign-in-proof.ts` (new), the start route, and the
  access event registry.
- `e2e/production-sign-in/` and `.github/workflows/production-sign-in.yml`.
- No schema change, no new dependency, no new route.

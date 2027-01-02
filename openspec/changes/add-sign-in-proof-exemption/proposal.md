## Why

A daily proof signs in to production from an automated browser: it types a test
address, reads the emailed code from a test inbox, and checks that the code
signs the address in. The start form's Turnstile check asks that browser for a click, so
the form sends nothing and the proof cannot run. The proof needs a narrow,
operator-controlled way past the bot check that keeps every other control.

So the daily proof skips the bot check. It proves the code sign-in, not
Turnstile. A separate case in the same proof loads the real Turnstile script on
the start form and checks that the widget renders, without submitting.

## What Changes

- Two new environment settings: `EXOMEM_SIGN_IN_PROOF_ADDRESSES` (a
  comma-separated list of test addresses) and `EXOMEM_SIGN_IN_PROOF_SECRET`.
  With either one empty or unset, behaviour is unchanged.
- `POST /api/exomem/access/start` skips the Turnstile verification when the
  typed address, normalized, is in the list and the request's
  `x-evermatter-sign-in-proof` header matches the secret in constant time. It
  logs the event `access.start.challenge_exempted` at each use. Nothing reads
  or alerts on that event yet.
- Every rate limit stays: the per-address, per-network and per-browser start
  limits, and the code-failure limits per device and per account.
- The proof stubs the Turnstile script in its browser and sends the header only
  on a request whose origin and path match the site under proof. It takes a
  code only from an email whose From header is the site's sender and whose
  subject is the code subject. A forged From can only make the proof fail.
- This change modifies the requirement "The start form is protected by a
  Turnstile challenge", which `launch-exomem-cloud-web` adds. The requirement
  keeps one SHALL that names the exception. Archive this change after
  `launch-exomem-cloud-web`: before that, the requirement is not in the
  canonical spec, and the archive refuses the delta.

Reused from the hosted-backup test bypass (`add-hosted-backup-test-bypass`): an
opt-in environment setting that is off when empty, one gate, an audit record at
each use, a bad setting that leaves the control on, and the runbook's settings
table with a rotation procedure. It differs in two ways: an exact address list
instead of a pattern, and a secret, so knowing a test address is not enough.

### What the control prevents, and what it costs

- The Turnstile check prevents scripted start requests that send sign-in email
  to many addresses. The exemption reopens that only for the configured test
  addresses, and only to a caller with the proof secret. The mail goes to the
  test inbox, which the operator owns, and the per-address limit still caps it.
- When the exemption fires wrongly, by a leaked proof secret, the cost is start
  requests to the test addresses, within their rate limits. The operator pays,
  in the test inbox's mail volume, and rotates the secret.
- When it fails to fire, by a missing or mismatched setting, the proof fails
  and opens its issue. No user is affected. The operator pays, in one
  investigation.

### Threat model of the proof's two secrets

- `TEST_INBOX_TOKEN` is the bigger secret. It reads every code that the test
  address receives, so with it alone a person can ask for a code in their own
  browser and sign in to the test tenant. The test tenant therefore holds no
  data. Each run opens one session and ends it by signing out, and spends one
  code failure; it stores nothing in the tenant.
- `SIGN_IN_PROOF_SECRET` alone only lets a caller skip the bot check for the
  test addresses, within their rate limits.
- The workflow passes each secret only to the steps that read it. The proof
  step runs the installed dependencies with both secrets, so the lockfile, not
  step scoping, decides which code can read them.
- The test inbox reads no authentication verdict, so forged mail that claims
  the site's sender can reach the proof. The proof then types a wrong code and
  fails; forged mail cannot sign anyone in.

## Capabilities

### Modified Capabilities

- `exomem-hosted-access`: the start form's Turnstile requirement names the
  sign-in proof's exception.

## Impact

- Web app: `src/lib/exomem-hosted/sign-in-proof.ts` (new), the start route, the
  access event registry, and the export of the code email's subject builder.
- Proof: `e2e/production-sign-in/`, `.github/workflows/production-sign-in.yml`,
  and the Worker check `.github/workflows/test-inbox-worker.yml`.
- Test inbox: the Cloudflare Email Worker `evermatter-test-inbox` with its read
  API on workers.dev, its Workers KV namespace, the Email Routing rule for
  `signin-test@evermatter.ai`, and its packages (`postal-mime`, and for
  development `wrangler`, `@cloudflare/workers-types` and `typescript`). They
  live in `infra/test-inbox-worker/`, whose README describes them; this change
  adds them with the proof.
- Operations: two bindings in `contracts/bws-exomem-production-v1.json`, the
  settings table, and the section "Production sign-in proof" in
  `docs/runbooks/exomem-cloud-operations.md`.
- No schema change, no new route in the web app.

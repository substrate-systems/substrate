## 1. Server

- [x] 1.1 Add `signInProofExempt` in `src/lib/exomem-hosted/sign-in-proof.ts`:
      off when either setting is empty, constant-time secret comparison, exact
      normalized address match.
- [x] 1.2 Skip `verifyTurnstileToken` in the start route when the request is
      exempt, and log `access.start.challenge_exempted`.
- [x] 1.3 Route tests: an exempt request reaches the start; a non-test address,
      a wrong or missing secret, and a missing setting each keep the bot check.

## 2. Proof

- [x] 2.1 Stub the Turnstile script in the proof's browser and send the header
      only to the site's start route, matched by origin and path.
- [x] 2.2 Take a code only from an email whose From header is the site's sender
      and whose subject is the code subject.
- [x] 2.3 Add a case that loads the real Turnstile script and renders the
      widget without submitting.
- [x] 2.4 Give each secret only to the workflow steps that read it; show the run
      as skipped while `SIGN_IN_PROOF_ENABLED` is not `true`, and fail on a
      missing secret once it is.
- [x] 2.5 Add a case that posts a start request without a Turnstile token or
      the proof secret and expects `challenge_failed`.
- [x] 2.6 Sign out at the end of the run; close the failure issue when a later
      run passes.
- [x] 2.7 Type-check and build the test inbox Worker in CI when it changes.

## 3. Operations

- [x] 3.1 Bind both secrets in `contracts/bws-exomem-production-v1.json`; add
      both settings, the threat model and the rotation procedures to
      `docs/runbooks/exomem-cloud-operations.md`.

## 4. Rollout

- [x] 4.1 Deploy the test inbox Worker with its `INBOX_TOKEN` secret from the
      `test-inbox-token` binding.
- [ ] 4.2 Deploy the web app with this change.
- [ ] 4.3 Set `EXOMEM_SIGN_IN_PROOF_ADDRESSES` to contain
      `signin-test@evermatter.ai`, and `EXOMEM_SIGN_IN_PROOF_SECRET` from the
      `sign-in-proof-secret` binding; redeploy.
- [ ] 4.4 Sign `signin-test@evermatter.ai` in once by hand, as the runbook's
      section "Production sign-in proof" says. Never a Covered invitation: it
      gives a running memory that is never released.
- [ ] 4.5 Create the GitHub environment `production-sign-in`, limited to `main`,
      and set its secrets `TEST_INBOX_TOKEN` and `SIGN_IN_PROOF_SECRET` from the
      same bindings.
- [ ] 4.6 Set the repository variable `SIGN_IN_PROOF_ENABLED` to `true`.
- [ ] 4.7 Run the workflow once; every case passes.

## 5. Archive

- [ ] 5.1 Archive after `launch-exomem-cloud-web`, whose requirement this
      change modifies.

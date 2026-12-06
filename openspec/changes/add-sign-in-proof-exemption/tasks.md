## 1. Server

- [x] 1.1 Add `signInProofExempt` in `src/lib/exomem-hosted/sign-in-proof.ts`:
      off when either setting is empty, constant-time secret comparison, exact
      normalized address match.
- [x] 1.2 Skip `verifyTurnstileToken` in the start route when the request is
      exempt, and record `access.start.challenge_exempted`.
- [x] 1.3 Route tests: an exempt request reaches the start; a non-test address,
      a wrong or missing secret, and a missing setting each keep the bot check.

## 2. Proof

- [x] 2.1 Stub the Turnstile script in the proof's browser and send the header
      on the start request only.
- [x] 2.2 Pass the secret to the daily workflow; skip with a notice when the
      workflow's secrets are absent.

## 3. Rollout

- [ ] 3.1 Set both settings in production and the secret in the repository, then
      run the proof once from the workflow.

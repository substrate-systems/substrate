## 1. Preparatory release

- [x] 1.1 Add migration 0112 with decision 13's tables, columns and session trigger. Only add; the preparatory build and later builds must run on it. Add `GRANT SELECT (factors_pending_since) ON exomem_tenants TO exomem_gateway` to `scripts/exomem-cloud-grants.sql`
- [x] 1.2 As the backstop behind the trigger, refuse in every path that creates an owner session an emailed code alone for an account with an active passkey, an authenticator app or pending enrolment, and say that sign-in for it is unavailable for now; refuse such an account an email change with the same words; in every such path, lock the tenant row before reading factors or inserting the session
- [x] 1.3 Prove the trigger and 1.2 with a PostgreSQL integration test that inserts a factor row directly: the trigger refuses an owner-session insert without a factor method, also when the only factor is a locked authenticator app, spares a marketplace reviewer's tenant, and the code path answers that sign-in and the email change are unavailable. Then release this build before any later task ships
- [x] 1.4 Delete every new table's rows for the account in the account-deletion scrub; prune used challenges after their expiry, expired pending rows, expired email checks and expired recovery sessions in the existing maintenance job

## 2. Settings and passkeys

- [x] 2.1 Read `EXOMEM_SIGN_IN_FACTORS`, `EXOMEM_PASSKEY_RP_ID`, the expected origins and `EXOMEM_TOTP_SEED_KEYS` in one settings module; offer passkeys only while the public base origin sits under the RP ID
- [x] 2.1a Let `EXOMEM_SIGN_IN_FACTORS` name single accounts for the trial on real devices, and test that it reaches no other account, that a passkey of an account it does not name signs nobody in, and that only the trial address offers a passkey: the sign-in page, the setup page and an app's window
- [x] 2.2 Add `@simplewebauthn/server` and `@simplewebauthn/browser`; build registration options with decision 3's policy and `prf: {}`, and sign-in options with no PRF extension; store PRF as yes, no or unknown
- [x] 2.3 Mint decision 4's self-contained challenges, one hour for a sign-in and five minutes otherwise; consume each once through the used-challenge table in the verify transaction; on a refusal as expired, ask for new options and restart the ceremony
- [x] 2.4 Add the registration, passkey sign-in, rename and remove routes; require user verification for a passkey sign-in on its own; store the UV flag; soft-revoke on removal
- [x] 2.5 Refuse a counter that goes backwards and email the owner once per passkey
- [x] 2.6 Guard every verify and factor-changing route with `validOrigin` from `oauth-consent.ts`

## 3. Second step

- [x] 3.1 Open the second step instead of a session from the code route when the account has a factor, and a recovery session when it is pending enrolment; carry the form nonce
- [x] 3.2 Complete it with a passkey, with or without user verification, or an authenticator-app code; create the session, set the device cookie and resume the OAuth continuation there
- [x] 3.3 In the invitation redeem route, open the second step for an existing owner with a factor before admission; admit the invitation in the transaction that completes the step
- [x] 3.4 Find every other path that creates an owner session and route it through the same check, as the backstop behind the trigger; list them in the PR

## 4. Authenticator apps

- [x] 4.1 Add `otpauth`; enrol with a server-made 160-bit secret, a QR code and a confirming code; encrypt the secret under the seed key ring with the tenant and authenticator IDs as additional data
- [x] 4.2 Accept steps T-1 to T+1 above the last accepted step with one conditional update; count tries before comparing
- [x] 4.3 Draw the code-miss budgets at the second step and the session's budget of 10 under an owner session; lock the app after 100 consecutive misses, keep it counted as a factor and email the owner
- [x] 4.4 Let the operator's unlock clear second-step budgets that authenticator-app misses spent, and nothing more

## 5. Email check, recovery and code keys

- [x] 5.1 Add the mailbox proof: the email check (send, pass and take, bound to an owner or recovery session, with the session's budget) and the session's own emailed-code, unexpired-invitation or recovery sign-in within 10 minutes, used once through `sign_in_check_used_at`; require a proof for every first factor and every code-key change on an account without a factor; add `takeFreshEmailCheck`, which only a passed check satisfies
- [x] 5.2 Implement decision 6's derivation in one client module and the signature check on the server with Node's `crypto`; test both against V1 to V3, the typed form and the four refusals
- [x] 5.3 Mint and confirm a recovery code at the first factor only when no recovery code key is active, saved in the same request as the factor
- [x] 5.4 Add the code-key add, revoke and replace routes; revoke a replaced key in the same transaction; refuse to revoke the last recovery code key while a factor exists; refuse every code-key route without a proof while the lock is on, and without a mailbox proof (5.1) on an account without a factor
- [x] 5.5 Add the recovery challenge and recovery routes; return each active code key's ID and version; in one transaction that locks the tenant row first, revoke passkeys, the authenticator app, owner sessions and assistant grants, keep service credentials, set pending enrolment, create the recovery session and set the device cookie
- [x] 5.6 Add `exomem_recovery_sessions` with its own cookie; serve only Home's recovery view, factor enrolment and sign-out; require a mailbox proof, and a code-key signature when a code key is active; end pending enrolment at the first new factor, clearing it before inserting an owner session whose methods name the factor
- [x] 5.7 Make the shared tenant predicate refuse a tenant pending enrolment, and show "Sign in on Home to finish recovery" on the consent page meanwhile; prove the token and service-credential lookups with a PostgreSQL test that runs them as `exomem_gateway` with the grant from 1.1
- [x] 5.8 Gate an email change on an account without a factor behind a passed email check; the session's own sign-in never replaces it, and without it the address does not change
- [x] 5.9 End the account's other owner sessions, and every approved app authorization whose code no app has exchanged, in the transaction that saves a first factor; say so on Home and in the change's email

## 6. Interface for the tenant lock

- [x] 6.1 Add `src/lib/exomem-hosted/sign-in-factors.ts` with `findPasskey`, `listPasskeys`, `revokePasskey`, `completeRekey`, the code-key operations, `checkTotp`, the email check and `sessionAuthentication`, each under an owner session
- [ ] 6.2 Verify ceremony proofs as decision 10 lays out: rebuild the message from the call, the calling session, the cell that `exomem_cloud_cells` maps to the account (for `completeRekey`, the new cell that the keys side's re-key record names) and the proof's challenge and times; check the times, verify only against that cell's ceremony public key and record the challenge until `exp`; pick the RFC 8785 serializer; test with decision 10's proof vector and its `keep` vector
- [x] 6.3 Record `authenticated_at` and `auth_methods` at every sign-in, an invitation's included; set `factor_checked_at` and add the factor to `auth_methods` at every factor check, verified passkey registration and confirmed authenticator-app enrolment; copy `authenticated_at`, `auth_methods`, `sign_in_check_used_at`, `factor_checked_at` and `factor_check_misses` on a session rotation
- [x] 6.4 Require a factor check within 15 minutes for later factor changes and for an email change when the account has a factor

## 7. Pages

- [x] 7.1 Sign-in: `autocomplete="username webauthn"` with conditional mediation on the email field, "Sign in with a passkey", and the second step with "Use your passkey", the authenticator-app field (`CodeSlots`) and "Lost your passkey or authenticator app?"
- [x] 7.2 After `NotAllowedError` or where `getClientCapabilities` shows that WebAuthn cannot run, offer another device, another browser, the authenticator app and, last and marked destructive, recovery; off the RP, say passkeys are unavailable here for now
- [x] 7.3 Home: the security card, the recommendation with "Not now", the first-factor email check, the warning that losing every factor and code loses the account, the recovery view, the apps to connect again after a recovery, and the signal calls after rename, removal, an unknown credential and an email change
- [x] 7.4 Check every new state at 1440 × 900 and 390 × 844, light and dark, in a real browser, with keyboard, screen-reader names and reduced motion

## 8. Notices, events and runbook

- [x] 8.1 Add the notice emails to the outbox, queued in the transaction of each change
- [x] 8.2 Add the content-free events to `observability.ts` and the new routes to the per-route timing and error events
- [x] 8.3 Document the preparatory release, the session trigger, the switch, the RP ID, the seed key ring and its rotation, the rollback lockout, that the preparatory build changes the email of an account without a factor with the session alone, the ban on rolling back below the preparatory build, which does so for every account, and the absence of any reset in `docs/runbooks/exomem-cloud-operations.md`

## 9. Proof

- [x] 9.1 PostgreSQL integration: no path gives an account with a factor, or pending enrolment, an owner session from the emailed code alone, with the switch on and off; a direct insert without a factor method is refused by the trigger, also when the only factor is a locked authenticator app
- [x] 9.2 PostgreSQL integration: after a recovery, every grant is revoked, service credentials stay but are refused until a new factor, a token issued in a race is refused, an emailed code gives only a recovery session, and enrolment without a mailbox proof or a code-key signature is refused, with the switch on and off
- [x] 9.3 PostgreSQL integration: on an account without a factor, a session older than 10 minutes cannot add a factor or change a code key without the email check; a fresh emailed-code or invitation sign-in authorises one such operation and no email change; an email change needs a passed check; a passed check authorises one operation only; after a passkey registration, the authenticator app needs no second check
- [x] 9.4 PostgreSQL integration: a used challenge or proof, an expired proof, a replayed or older authenticator-app code and a backwards counter are refused under concurrency
- [x] 9.5 PostgreSQL integration: the trigger refuses every owner session while the account is pending enrolment, and the completing enrolment inserts its session after clearing it; a sign-in racing a recovery leaves no owner session from before the recovery; a rotated session keeps its sign-in time, used proof and spent budget; no request or stored row holds a code
- [x] 9.6 PostgreSQL integration: an invitation redeemed by an owner with a factor stays unused until the second step completes
- [x] 9.7 Unit: the authenticator-app check against the RFC 6238 test vectors, the session's budget sparing the account's, and the argument hash giving one value for reordered `keep` lists and decision 10's code-unit `keep` vector
- [ ] 9.8 On real hosts, record a platform passkey, a security key, a phone's QR code and an authenticator app signing in from each named app's window (decision 11). While the switch names the test account, add `passkey=trial` to the address in that window. In an app's window without an address field, record the second step only, which counts as the proof for that window; record its first sign-in by passkey after the switch is on for everyone
- [ ] 9.9 On real devices, register a platform passkey, a FIDO2 security key and a U2F-only key with `prf: {}` in Chrome, Safari and Firefox; record the prompt, the result and `prf.enabled`
- [x] 9.10 Count queries per new route and for the token lookup on generated data at the 10,000-tenant target, and record p95 server time against the 300 ms budget; compare the token lookup and an owner-session insert under the trigger against the base branch on the same host and instrument. Accepted 2026-12-07: every route's query count is flat and its p95 is within the budget, and the token lookup shows no regression. The owner-session insert pays for the trigger that this change adds on purpose; that is added work proven within its budget, not a regression of an unchanged path. The results are kept privately; `add-sign-in-reset` task 5.3 commits the script that reproduces them

## 10. Delivery

- [ ] 10.1 Put the proposal and design in front of a blind critic and resolve its findings
- [ ] 10.2 Send the keys side, and confirm that its tests use the vectors:
  - decision 6 and its vectors;
  - decision 10's operations, argument encoding and proof message, with one vector per operation, each a full message and its signature;
  - `completeRekey`'s `keep` includes passkeys enrolled during the re-key, passed by credential ID;
  - recovery returns each code key's ID as well as its version;
  - the TOTP-lock residual and the PRF wording;
  - a corrected sentence for its "both the owner session and the mailbox" risk: on an account without a passkey or authenticator app, the mailbox alone gives an owner session, and a stolen session alone changes the address only with a fresh code from it;
  - `takeFreshEmailCheck` for its lock turn-on, which the session's own sign-in does not satisfy, and the residual: a session stolen within 10 minutes of sign-in can add a passkey and lock out an owner without a factor;
  - a proof verifies only against the ceremony key of the cell that the account-to-cell mapping names, and a `completeRekey` proof only against the re-key's new cell, which its re-key record must name; `keep` sorts by UTF-16 code units, with decision 10's vector;
  - `completeRekey` runs in its cutover transaction or after that commits, never before the new cell's import is verified;
  - sign-in's recovery keeps access-log sessions, which show only content-free metadata about operator access, unlike the keys side's recovery, which ends every session;
  - its "every lost factor goes through recovery" requirement limited to tenant-locked accounts;
  - its recovery scenario gets a recovery session, not an owner session; in it the keys side calls nothing of decision 10 and reaches no cell, and its ceremonies run under the owner session that the first new factor creates
- [ ] 10.3 Add a user note
- [ ] 10.4 Turn the switch on only after task 1.3's release, `move-cloud-to-evermatter-hosts` task 4.4 and tasks 9.8 and 9.9
- [ ] 10.5 Archive this change with `openspec archive` only after `make-sign-in-code-only` is archived. This change modifies a requirement that `make-sign-in-code-only` adds

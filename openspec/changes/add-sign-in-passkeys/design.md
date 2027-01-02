## Context

The facts this change rests on:

- Sign-in today is an emailed six-digit code, valid 15 minutes, five tries per code, accepted only in the browser that asked (change `make-sign-in-code-only`, decisions 1-8). A miss draws a failure budget: the known browser's own (20 a day) when it holds a valid device cookie for the account, else the account's (20 a day) and the network address's (50 an hour). The operator's unlock (`POST /api/exomem/admin/sign-in-unlock`) clears those budgets. The code route answers one refusal and pads every answer to a 600 ms floor (`START_RESPONSE_FLOOR_MS`, `access.ts`).
- The device cookie (`sign-in-device.ts`) selects budgets only. It signs nobody in.
- Rate limits are counters in PostgreSQL (`takeExomemRateLimit`, `rate-limit.ts`), so taking one is a write.
- A browser session lives 7 days (`EXOMEM_SESSION_TTL_MS`, `sessions.ts`) and records no authentication method or time (`exomem_sessions`, migration 0017). The access-log sign-in already keeps its restricted sessions in a table and cookie of their own (`exomem_cloud_access_sessions`, migration 0083), so the owner-session code never sees them.
- The account is the tenant: `exomem_tenants.owner_user_id` is unique, so one identity owns one tenant. The `users` row is shared with other products. The tenant ID is a UUID and is not a cell ID.
- Every assistant token and service credential reaches a cell through one lookup each, and both share the tenant predicate `exomem_cloud_tenant_access_allowed` (migration 0088), which reads the tenant row by primary key on every request (`cloud-oauth.ts`, `cloud-service-credentials.ts`). The predicate is `SECURITY INVOKER`, so the gateway role needs a column grant for each tenant column it reads (`scripts/exomem-cloud-grants.sql`). Only operators issue service credentials.
- An email change today sends a confirmation link to the new address and a cancellation link to the current one, and the new address confirms within 15 minutes (`email-change.ts`, `exomem_email_changes`, migration 0077).
- Owner sessions are inserted by the code route, the invitation paths, the reviewer store and a session rotation (`db.ts`, `cloud-admission.ts`, `cloud-reviewer-access-store.ts`). A reviewer session carries `reviewer_credential_id`, and a reviewer's tenant carries `marketplace_reviewer_purpose` (migration 0035).
- The consent route checks that a request comes from the page's own origin with `validOrigin` (`oauth-consent.ts`): `Sec-Fetch-Site` when the browser sends it, else `Origin` against `Host`.
- The app pages (sign-in, consent, Home) serve on the origin that `EXOMEM_PUBLIC_BASE_URL` names, and other product hosts redirect them there with a 307. Moving that origin to `https://evermatter.ai` is task 4.4 of `move-cloud-to-evermatter-hosts`, still open.
- `EXOMEM_CONTROL_PLANE_KEY` keys the code HMAC, the device cookie and `encryptSecret`. Rotating it makes every device cookie unknown.
- The keys side is the tenant lock: change `make-cloud-cells-operator-resistant` in the Evermatter repository, branch `spec/customer-held-keys`, design D3, section "Customer-held keys". It sets:
  - one passkey credential for sign-in and its PRF unlock, under the relying party `evermatter.ai`, with PRF requested only in its unlock and unwrap ceremonies on Home's origin, never at sign-in;
  - a recovery code of 128 random bits in unpadded RFC 4648 Base32, and an optional contact code of equal power;
  - the code's sign-in key under the HKDF label `evermatter/lock/v1/signin/code`, with the account ID and a code-key version in the info field ("Key derivations");
  - account recovery with a code and the mailbox, then pending enrolment, in which no session reaches a cell ("Account recovery");
  - an unwrap ceremony whose ceremony key pair signs a one-use platform challenge that binds the cell, the session, the operation and a hash of its arguments; the platform stores only the ceremony public key ("Unwrap ceremony");
  - a re-key that revokes every passkey except the ceremony's through sign-in, and every passkey when it runs without a secret ("Methods after a re-key");
  - a fresh emailed code in the same flow to turn the lock on for an existing cell (its task 5.20);
  - "No secret left": a notified wait of 7 days by default, never under 3;
  - with the lock on, losing every unlock method and every code loses access, and the product says so before the tenant turns the lock on.
- The load target is 10,000 tenants (`openspec/project.md`).
- WebAuthn Level 3 is a W3C Recommendation.

## Decisions

### 1. One relying party: `evermatter.ai`

Every passkey uses the RP ID `evermatter.ai`, set once in its own setting and never derived from a host. A changed RP ID orphans every passkey and every keys-side wrap, so the value must not follow a host switch or its rollback.

- Ceremonies run on `https://evermatter.ai`, where Home also serves, so the keys side's unlock uses the same credential.
- The system offers passkey ceremonies only while the public base origin's host is the RP ID or a subdomain of it, whatever the switch says. Passkeys therefore ship after task 4.4.
- No related origins document. While the pages serve outside the RP ID, for example after a rollback of task 4.4, the second step says that passkeys are unavailable here for now. It offers the authenticator app when the account has one, and recovery only last (decision 11). A related origins list would cover only some browsers and would need removing later; a rollback is short.
- The server verifies each response against a configured list of expected origins. It never trusts the `Host` header.
- Preview deployments get no passkeys. Local development uses `localhost`.

### 2. A passkey signs in on its own; an emailed code needs the second step

The sign-in page's email field asks for passkeys with conditional mediation (`autocomplete="username webauthn"`), so saved passkeys appear in autofill. A "Sign in with a passkey" button runs the modal ceremony, which also covers a security key and another device's QR code (hybrid). A passkey signs in alone only with user verification. It is then two factors in one ceremony and phishing resistant (SP 800-63B-4 §3.1.7, §3.2.5).

Typing an address continues the code step of `make-sign-in-code-only`, unchanged up to a correct code. Then:

- An account with no factor signs in as today.
- An account with a passkey or an authenticator app gets the second step in the same window: "Use your passkey" (the account's credentials in `allowCredentials`), the authenticator app's six digits (the same `CodeSlots` field), and the fallbacks of decision 11.
- An account pending enrolment (decision 7) gets a recovery session, never an owner session.

The second step is a pending sign-in: a row bound to an HTTP-only cookie, carrying the form nonce of the app's request, living 10 minutes, with five tries, granting nothing else. Only a person who has just proved the mailbox sees it, so it enumerates nothing to a stranger.

Every other path that would create an owner session for an account with a factor takes the same step. An invitation link that an existing owner redeems runs the second step first. The invitation is admitted, with its session and grant, only in the transaction that completes the second step, so a refused step leaves it unused. An account pending enrolment admits no invitation until it adds a factor. Reviewer and canary credentials are unchanged, and reviewer accounts cannot add factors.

An authenticator app never signs in without the emailed code: alone it would be one factor with no identifier. By NIST's count an emailed code is not an authenticator (SP 800-63B-4 §3.1.3.1), so an emailed code plus an authenticator app is below AAL2. The product claims "a second factor", not an assurance level.

### 3. Ceremony policy

- **Any authenticator.** Attestation `none`, no AAGUID allow-list. SP 800-63B-4 Appendix B says unavailable attestation should not block syncable authenticators in public-facing applications. The keys side keeps its own tested and deny lists for PRF wraps.
- **User verification.** Registration and the second step ask for it as `preferred`. A passkey sign-in on its own requires it, and a response without the UV flag is refused there. A security key without user verification, such as a U2F-only key, can therefore be added but works only in the second step, after the emailed code. Home labels it "Works after the emailed code". Each passkey records whether it verified the user at registration.
- **Discoverable credentials preferred** (`residentKey: "preferred"`). A non-discoverable credential works in the second step, where `allowCredentials` names it.
- **PRF capability.** Registration sends `extensions: { prf: {} }`: it asks only whether the credential supports PRF, with no evaluation input, so no output exists. The keys side's sentence that PRF is requested only in its ceremonies means evaluation; task 10.2 asks it to say so. Sign-in stores `prf.enabled` from the client extension results as yes, no or unknown; a browser that returns no PRF result leaves it unknown, never no. Sign-in never sends PRF input at authentication and never reads PRF output. The reason for the request: a CTAP2 security key is understood to enable `hmac-secret` for a credential only when its registration asks for it, so a key registered without the request could never serve the keys side's unlock. Unverified: that CTAP `hmac-secret` behaviour, and that every browser passes `prf: {}` to security keys and platform authenticators without a changed prompt or a failure. Task 9.9 tests both on real devices.
- **Hints.** Home offers "Add a passkey" (`client-device`, `hybrid`) and "Add a security key" (`security-key`, cross-platform attachment).
- **Stored per credential:** credential ID (unique across accounts and kept after revocation), COSE public key and algorithm, signature counter, transports, AAGUID, attachment, backup eligibility and state, UV at registration, PRF enabled, name, added, last used and revoked times. Removal revokes a passkey and keeps its row, so the keys side can read its status. Ten active passkeys per account at most.
- **Counter.** When the stored or the new counter is non-zero and the new one is not greater, the sign-in is refused, an event is recorded and the owner is emailed once for that passkey (`#sctn-sign-counter`).
- **Backup state.** Home shows "Synced" or "This device only" from the flags, and suggests another factor when every passkey is device-only and no authenticator app exists (`#sctn-credential-backup`).
- **Signals.** Home calls `signalAllAcceptedCredentials` after a removal or rename, and the sign-in page calls `signalUnknownCredential` after an unknown credential (`#sctn-signal-methods`).
- The WebAuthn user handle is 32 random bytes per account. `user.name` is the account email; Home calls `signalCurrentUserDetails` after an email change.

### 4. Challenges and request origin

A ceremony challenge is 58 bytes: a format version, a purpose (sign-in, second step, registration or factor check), an expiry, a 16-byte nonce and an HMAC-SHA256 tag. The tag covers those fields and the binding of the purpose: nothing for a sign-in, the pending sign-in for the second step, the session for registration and factor checks. Its key derives from the control-plane key under its own label. The browser returns the challenge inside `clientDataJSON`, so no cookie carries it.

The expiry is one hour ahead for a sign-in challenge and five minutes ahead for every other purpose. A sign-in challenge binds nothing, works once and verifies only in a response from an expected origin, so a long life costs only its used-challenge row. One hour covers an autofill request that waits while the sign-in page stays open.

The verify route checks the tag against the binding it expects, then the expiry, then inserts the challenge's SHA-256 digest into `exomem_sign_in_used_challenges` with the challenge's expiry. A second use conflicts on the unique key and is refused. A rotated control-plane key voids only the open ceremonies.

When the verify route refuses a challenge as expired, the page asks for new options and starts the ceremony again: autofill waits again, and a modal ceremony asks the person to choose the passkey once more. The page never aborts a waiting request on a timer.

Database work: the sign-in options route reads no account and writes only the network address's rate-limit counter. Second-step and registration options also read the account's active credentials by one indexed query. Every verify writes the used challenge in its transaction.

Every route that verifies a ceremony, a code, a code-key signature or an email check, and every factor-changing route, accepts only same-origin requests through `validOrigin` from `oauth-consent.ts`. The form nonce or session CSRF proof stays the CSRF defence.

### 5. Authenticator apps

- **Secret.** 160 random bits (RFC 4226 §4 recommends 160), SHA-1, six digits, 30-second steps, the parameters that common apps read. Home shows the secret once, inside the signed-in session, as a QR code (`otpauth://` URI, issuer "Evermatter") and as text. The owner confirms with a current code; an unconfirmed secret expires after 10 minutes.
- **At rest.** AES-256-GCM under a dedicated key ring (`EXOMEM_TOTP_SEED_KEYS`). Each envelope names its key ID, and the additional data binds the tenant ID and the authenticator ID. The control-plane key can rotate without breaking authenticator apps. A database copy alone reveals no secret. The operator holds the key and could compute codes.
- **Replay.** The server accepts the steps T-1, T and T+1, and only a step greater than the last one it accepted for that authenticator, set by one conditional update (RFC 6238 §5.2; SP 800-63B-4 §3.1.4.2).
- **Budgets at the second step.** A try takes its units before the compare. It draws the code-miss budgets: the known browser's own, else the account's and the network address's. It also takes one of the pending sign-in's five tries. A right code gives the units back.
- **Budgets inside a session.** A check under an owner session (a factor change on Home, an email change, the keys side's `checkTotp`) draws only that session's own budget: 10 misses. Once it is spent, the session's checks are refused until the owner signs in again. A stranger therefore cannot spend the budget that the owner's checks need.
- **Consecutive cap.** Every miss, at the second step or in a session, counts toward one cap per authenticator app. After 100 consecutive misses the app is locked: it accepts no code, the account still counts it as a factor, and the owner is emailed (SP 800-63B-4 §3.2.2). The way back is a passkey, after which the owner removes the app and adds it again, or recovery. The emailed code alone never is. An accepted code resets the count. The operator's unlock does not.
- **Residual for the keys side.** The keys side gates its unlock and unwrap ceremonies with a TOTP check when the owner enrolled one. Someone who holds the mailbox can spend the account's 20 misses a day at the second step, so in about five days they can lock the app. The keys side's unlock then waits until the owner removes and re-adds the app with a passkey, or recovers. Each lock emails the owner. The keys side should name this in its own risks.
- **Device cookie.** It only selects budgets. It never skips the second step, so a stolen device cookie stays worth no more than `make-sign-in-code-only` decision 7 says.

### 6. Codes and code keys

**One derivation for both repositories.** Sign-in and the keys side derive a code's sign-in key the same way, and both test suites check the vectors below:

1. Normalise the code: remove every U+0020 space, U+0009 tab, U+000A line feed, U+000D carriage return and U+002D hyphen-minus, then convert ASCII `a`-`z` to uppercase. Any other character stays and fails step 2.
2. Require exactly 26 characters from the RFC 4648 Base32 alphabet (`A`-`Z`, `2`-`7`). Decode them to 16 bytes. Refuse a code whose last character leaves non-zero trailing bits.
3. Run HKDF-SHA256 (RFC 5869). The input keying material is the 16 decoded bytes. The salt is 32 zero bytes. The info is the ASCII label `evermatter/lock/v1/signin/code`, one zero byte, the tenant ID's 16 bytes (RFC 9562 byte order) and the code-key version as 4 bytes big-endian. The output is 32 bytes.
4. Use the output as an Ed25519 private key seed (RFC 8032) and derive the public key.
5. To prove the code, sign with pure Ed25519 the ASCII label `evermatter/signin/v1/code-challenge`, one zero byte, the tenant ID's 16 bytes, the version as 4 bytes big-endian and the 32-byte challenge.

The account ID is the tenant ID: the tenant is the Exomem account, while the `users` row is shared with other products. The keys side's label is kept as it is. Vectors, computed with Node's `crypto` and cross-checked with `@noble/hashes` and `@noble/ed25519`:

| Vector | Code | Tenant ID | Version | Public key (hex) |
|---|---|---|---|---|
| V1 | `AAAQEAYEAUDAOCAJBIFQYDIOB4` (bytes `00`…`0f`) | `00000000-0000-4000-8000-000000000001` | 1 | `3d32fae6018856b82e6ab795664037c710b50495d765ce328a13e3e532b2c739` |
| V2 | as V1 | as V1 | 2 | `b4a60f5e6a6d33b645439278e3bba00e71a0cb949e8e4b62f4c86e9e98c66d99` |
| V3 | as V1 | `00000000-0000-4000-8000-000000000002` | 1 | `4e0dd5b581804bf175059225495ea16899b0c2b5cd763fc4338a1dee9ac1d62d` |

- V1's seed is `9d5d495692b88275a8a049cb29753a5b1a17448fc7259db70713a056c9f4a659`.
- With the challenge bytes `a0`…`bf`, V1's signature is `697ae5a047d2352904ba3e1bd62970b07f79ab13bca98c2948c5fcdb20c072628bbe6d0f048805b887a8877eb2aa8ad3a600afb9212c655deb2240d3123bd809`.
- The typed form ` aaaq-eaye-auda-ocaj-bifq-ydio-b4 `, with a space at each end, gives V1's public key.
- `AAAQEAYEAUDAOCAJBIFQYDIOBB` (non-zero trailing bits), 25 characters, any `0`, `1`, `8` or `9`, and a no-break space are refused.

**What sign-in stores.** Only the public key and the version, which is unique within the account across both kinds. The code never reaches the server. The keys side unwraps its root with the same code, so a code that crossed the server would be readable by the operator at every recovery. The public key is a one-way form of the code (SP 800-63B-4 §4.2.1.1); testing a guess means searching 128 bits.

**Issuing.** Adding the first passkey or authenticator app issues a recovery code only when the account holds no active recovery code key. The client mints it, Home shows it with copy and download, and the owner enters it back. The factor and the code key are then saved in one request (§4.2.1.1). The owner may add a contact code, a second code of equal power for a trusted person (§4.2.1.3). An account holds at most one active code key of each kind. While a factor exists, the recovery code key can be replaced but not revoked. Replacing a code key revokes the old one in the same transaction, so a replaced code stops working at once. Adding, replacing or revoking a code key needs decision 8's mailbox proof on an account without a factor, and decision 12's factor check on an account with one.

**While the tenant lock is on,** codes change only through the keys side's ceremony, which calls the code-key operations of decision 10 with its proof. Sign-in's own code routes refuse. Sign-in reads whether the lock is on from the keys side's record, never from a copy of its own. When the keys side mints its codes, it replaces the sign-in code keys through the same operation, so one recovery code serves both.

### 7. Recovery

**Flow.** From the second step, after a correct emailed code:

1. The browser asks for a recovery challenge. Sign-in returns the tenant ID, the ID and version of each active code key (one or two) and a 32-byte challenge stored on the pending sign-in.
2. The person types a recovery or contact code. The client cannot tell which code it holds, so for each version it derives the key pair and signs (decision 6). It sends every signature, each with its code key's ID, in one call; sign-in verifies each against its own key, and one valid signature is enough. The call counts as one try, and sign-in returns no public key.
3. A valid signature recovers the account in one transaction. It revokes every passkey, removes the authenticator app, revokes every owner session and the pending sign-in, revokes every assistant grant, and sets the account pending enrolment. It creates a recovery session and sets the device cookie for this browser, so a code holder's browser draws its own budgets from then on. It queues the recovery notice and records the event.

This is a saved code plus an issued one (the emailed code, §4.2.1.2), which SP 800-63B-4 §4.2.2.2 accepts for an AAL2 account. A wrong code draws the pending sign-in's tries and the code-miss budgets.

**Assistant grants.** Sign-in cannot tell an owner's grant from one that a thief created with a stolen factor or session, so recovery revokes every grant. The recovery email and Home list the apps to connect again. Home keeps the list until the owner acknowledges it (`recovery_acknowledged_at`, migration 0114), and while the account waits for a new factor, a trigger refuses every new assistant grant. Service credentials stay: only operators issue them, so a thief cannot have made one. While the account is pending enrolment, the shared tenant predicate refuses every token and service credential of the account, so a grant created in a race with the recovery reaches no cell either, and a service credential resumes only after a new factor. The token lookup already reads that tenant row by primary key, so the check adds no query. An app that starts a new authorization meanwhile reaches a consent page that says "Sign in on Home to finish recovery".

**Pending enrolment.** From a recovery until the owner adds a passkey or an authenticator app, the account is pending enrolment, as the keys side's "Account recovery" requires. The second step counts it as a factor. A correct emailed code then gives only a recovery session, also with the switch off.

**Recovery sessions.** They live in `exomem_recovery_sessions` with their own cookie, as the access log's sessions do. The owner-session code never reads that cookie, so a recovery session cannot reach consent, a grant, an export, a capture or a cell by construction. It reaches Home's recovery view, factor enrolment and sign-out, and lasts one hour. Enrolment there follows decision 8, and the recovery itself counts as its mailbox proof for 10 minutes. When the account holds an active code key, enrolment also needs a code-key signature in that session; a session that came from a recovery has one. A mailbox alone therefore never turns a recovered account into a signed-in one. Adding the passkey or authenticator app clears pending enrolment, revokes the recovery session and creates an owner session whose methods name the new factor. The keys side calls nothing of decision 10 in a recovery session; its ceremonies wait for that owner session.

**What recovery keeps.** Code keys stay, because the keys side's unlock may still need the same code. Access-log sessions (`exomem_cloud_access_sessions`) also stay: they show only content-free metadata about operator access and reach no cell. This differs from the keys side's recovery, which ends every session. The app request that started the sign-in is not resumed; the person starts again from the app.

**Replacing a used code.** NIST asks to invalidate a used saved code and issue a new one (§4.2.1.1). Sign-in cannot do that alone while the keys side wraps its root under the same code. After recovery, Home asks the owner to replace it: through sign-in's own replace without the tenant lock, through the keys side's ceremony with it.

**No operator reset.** The operator has no route that removes a factor or a code key.

### 8. A factorless account proves its current mailbox

On an account without a factor, three kinds of operation need a fresh proof of the current address in that session: adding the first passkey or authenticator app, adding, replacing or revoking a code key, and changing the account email.

**Mailbox proof.** Either of these is one proof, and each authorises one operation in its session within 10 minutes, which uses it:

- **The session's own sign-in.** An owner session whose methods include the emailed code or an invitation, or a recovery session, holds one proof from its `authenticated_at`. An invitation counts only for the session that redeeming an unexpired invitation created, because its link reached the mailbox as an emailed code does. An existing owner without a factor who redeems an older unexpired link gets an owner session today anyway. Sign-in marks the proof used in `sign_in_check_used_at`. A new owner who adds a passkey right after sign-in, or an owner finishing a recovery, therefore gets no second email.
- **An email check.** Home asks sign-in to send a six-digit code to the account address. The code lives 15 minutes, has five tries and binds to the session that asked, owner or recovery. Sign-in stores only its HMAC, as for sign-in codes. Misses draw the session's budget of 10 (decision 5), and sends draw the existing per-account email limits.

**A fresh code only.** Two operations take only a passed email check, never the session's own sign-in: an email change on an account without a factor, and the keys side's lock turn-on, which keeps its own rule of a fresh emailed code in the same flow (`takeFreshEmailCheck`, decision 10).

**An address the owner no longer reads.** Nothing replaces the fresh code for an email change on an account without a factor. An owner who holds no factor and lost the mailbox therefore cannot change the address. That is the cost of keeping a stolen session from moving it.

**What a stolen session gets.** A stolen owner session whose sign-in is more than 10 minutes old, or whose proof is used, adds no factor, changes no code key and changes no address. A session stolen within 10 minutes of its sign-in carries that sign-in's unused proof: it can spend it on a passkey, which locks a factorless owner out (Risks). Someone who holds the mailbox of an account without a factor still gets an owner session from the emailed code, and every proof with it (Risks).

Later changes on an account with a factor need a recent factor check instead (decision 12): further factors, removals, code-key changes and an email change.

### 9. No reset in this change

An operator-free reset after the loss of every factor and every code is an open owner decision for a later change. Until then, such an owner loses the sign-in account, because no operator path removes a factor (decision 7). Home says so before the first factor is saved, and Risks names it. With the tenant lock on, the keys side already discloses the same loss.

### 10. Interface for the keys side

One module, `sign-in-factors.ts`, holds every operation the keys side calls. Each takes an owner session; a recovery session cannot reach them, because it is not one.

- `findPasskey(session, credentialId)` returns one passkey of the session's account by credential ID, with its stored facts and its status: active, or revoked with the time and cause (owner, recovery, keys side). The keys side's unlock calls it to refuse a revoked passkey.
- `listPasskeys(session)` returns every passkey of the account with the same facts and status.
- `revokePasskey(session, credentialId, proof)` revokes one passkey.
- `completeRekey(session, { keep, codeKeys }, proof)` serves both re-keys. In one transaction it revokes every active passkey except those in `keep`, revokes every code key and adds the new ones. `keep` names the passkeys that survive: the ceremony's passkey for a re-key with a secret, and every passkey enrolled during the re-key, which the keys side passes by credential ID. A re-key without a secret keeps only passkeys enrolled during it. Its proof is signed by the ceremony key of the cell that the re-key creates. The keys side registers that key only after its ceremony or its completed 7-day wait, so the wait stays the keys side's to enforce. The keys side calls `completeRekey` in its cutover transaction or after that commits, never before the new cell's import is verified.
- `addCodeKey`, `revokeCodeKey` and `replaceCodeKeys` take public keys, kinds and versions that the client derived, or a code key's ID to revoke, never a code, plus a proof while the lock is on.
- `checkTotp(session, code)` applies decision 5's replay rule, the session's budget and the cap, and records the check time on the session.
- `sendEmailCheck(session)` and `passEmailCheck(session, code)` run decision 8's email check. `takeFreshEmailCheck(session)` uses one passed check and never the session's own sign-in, so the keys side's lock turn-on (its task 5.20) keeps its fresh emailed code in the same flow.
- `sessionAuthentication(session)` returns the session's ID, its sign-in time, its methods (emailed code, passkey, authenticator app, code key, invitation) and the time of its last passkey or authenticator-app check.

**Ceremony proofs.** A proof replaces decision 12's 15-minute factor check for the keys side's calls. It is a pure Ed25519 signature by the cell's ceremony key over this message: the ASCII label `evermatter/signin/v1/ceremony-proof`, one zero byte, then the UTF-8 bytes of the RFC 8785 canonical JSON of an object with exactly these members:

| Member | Value |
|---|---|
| `v` | `1` |
| `op` | the operation name |
| `cell` | the account's cell from the account-to-cell mapping (`exomem_cloud_cells`), or for `completeRekey` the re-key's new cell; 16 lowercase Base32 characters |
| `session` | the calling owner session's ID from `sessionAuthentication`, a lowercase UUID |
| `args` | the argument hash, lowercase hex |
| `challenge` | the keys side's 32-byte one-use challenge, unpadded base64url |
| `iat`, `exp` | issued-at and expiry, integer Unix seconds; `exp` is after `iat` by 300 at most |

The call carries `challenge`, `iat`, `exp` and the signature. Sign-in fills every other member itself: `v`, `op` and `args` from the call, `session` from the calling session, and `cell` from the account-to-cell mapping, or for `completeRekey` from the new cell that the keys side's re-key record names. A proof made for another call, session, argument list or cell therefore fails the signature. In the call's transaction, sign-in:

1. Refuses a proof whose `exp` is not after the server time, whose `iat` is more than 60 seconds ahead of it, or whose `exp` is more than 300 after `iat`.
2. Verifies the signature against the ceremony public key that the keys side stores for that cell, and no other.
3. Inserts the challenge's digest into `exomem_sign_in_used_challenges` with `exp` as its expiry, so a proof works once and its row lives until the proof could no longer verify.

A session that rotates during the ceremony gets a new ID, so its proof fails and the keys side starts again.

The operation is one of `signin/v1/revokePasskey`, `signin/v1/completeRekey`, `signin/v1/addCodeKey`, `signin/v1/revokeCodeKey` and `signin/v1/replaceCodeKeys`. The argument hash is SHA-256 over the RFC 8785 canonical JSON of the call's arguments:

- `revokePasskey`: `{"credentialId"}`.
- `completeRekey`: `{"keep", "codeKeys"}`.
- `addCodeKey`: `{"kind", "version", "publicKey"}`.
- `revokeCodeKey`: `{"codeKeyId"}`.
- `replaceCodeKeys`: `{"codeKeys"}`, each entry `{"kind", "version", "publicKey"}`.

In that JSON, credential IDs are unpadded base64url, public keys are lowercase hex, versions are integers, code key IDs are lowercase UUIDs, `keep` is sorted ascending by UTF-16 code units, the order RFC 8785 uses for member names, without duplicates, and code keys are sorted by version. For `keep` = `bQ`, `Cw` and one recovery code key of version 2 with V2's public key, the arguments are `{"codeKeys":[{"kind":"recovery","publicKey":"b4a60f5e6a6d33b645439278e3bba00e71a0cb949e8e4b62f4c86e9e98c66d99","version":2}],"keep":["Cw","bQ"]}` and the hash is `9afe60fb3d4ddfbe45f113cab32dcea839f00fb67986de3141c76b1cc00f519e`. A locale-aware sort would put `bQ` first and give another hash.

**Proof vector.** Ceremony seed `20`…`3f` (public key `29acbae141bccaf0b22e1a94d34d0bc7361e526d0bfe12c89794bc9322966dd7`), arguments `{"credentialId":"AQIDBAUGBwg"}` (bytes `01`…`08`), argument hash `f50cbb6a4ec12696f5a902cbbd53eeef8b072078138e10a596e98da5678c0a45`, challenge bytes `c0`…`df`. After the label and its zero byte, the message is:

```
{"args":"f50cbb6a4ec12696f5a902cbbd53eeef8b072078138e10a596e98da5678c0a45","cell":"abcdefghijklmnop","challenge":"wMHCw8TFxsfIycrLzM3Oz9DR0tPU1dbX2Nna29zd3t8","exp":1798761900,"iat":1798761600,"op":"signin/v1/revokePasskey","session":"00000000-0000-4000-8000-000000000010","v":1}
```

Its signature is `76436ba1cdb7cba567092b7cd8c0c380b451dbbdef55a60d43ef6bb67065f913444e4da60d3fd52283cffa0f48db64c04fce9016cbb33ee6ce2b1e161c46ab05`, computed with Node's `crypto` and cross-checked with `@noble/ed25519`. Task 10.2 publishes one such vector, a full message and its signature, for each operation.

A change made with a proof takes effect at once with the keys side's notice. Removing a passkey removes no key wrap and calls nothing on the keys side.

### 11. App sign-in windows and failed ceremonies

An app opens the authorization page in one of these windows:

- **A browser tab or popup** (claude.ai, ChatGPT and Gemini on the web). Full WebAuthn.
- **The system browser**, opened by a desktop or command-line app for a loopback redirect (Claude Desktop, Claude Code, Codex, Cursor). Full WebAuthn. RFC 8252 §8.12 tells native apps not to use embedded user agents.
- **A system web view** on a phone (`ASWebAuthenticationSession`, Android Custom Tabs or AuthTab). passkeys.dev lists WebAuthn as available.
- **An embedded web view** (`WKWebView`, Android `WebView`, Windows). WebAuthn is missing or limited to the app's own domains.

The page detects WebAuthn with `getClientCapabilities`. When a ceremony fails, with `NotAllowedError` or another error, the second step offers, in this order:

1. "Use a passkey on another device", which runs the ceremony with the `hybrid` hint (a QR code);
2. a line suggesting another browser on this device;
3. the authenticator app, when the account has one;
4. last, "Recover with a recovery code", marked as removing every passkey, the authenticator app and every app connection.

In a window whose browser has no WebAuthn, an owner with a passkey does not get the first offer: the step says that this window can't use passkeys and names another browser, because a passkey on another device also needs WebAuthn here. A web view that has WebAuthn but limits it to the app's own domains cannot be told apart before the ceremony, so it fails there and gets the list above.

Verified so far: nothing on a real host. Task 9.8 records each named app's window.

### 12. Home, checks, notices and events

- **Recommendation.** Home recommends what the account lacks: a passkey, an authenticator app or both. It shows one card after sign-up, at an existing account's first Home visit after the switch turns on, and when the owner turns on the tenant lock: "Anyone who can open your email can sign in to your Evermatter. Add a passkey, and an authenticator app for windows that can't use one." "Not now" dismisses it. Home never requires either.
- **Security card.** Passkeys (name, "Synced" or "This device only", "Works after the emailed code" when applicable, added, last used, "Rename", "Remove"), the authenticator app (add, remove, locked), the recovery code ("Replace") and the contact code (add or remove). One query loads it. Before the first factor is saved, Home says that losing every passkey, the authenticator app and every code loses the account (decision 9).
- **Factor checks.** When the account holds a factor, adding or removing a factor or a code key needs a passkey or authenticator-app check on that session within 15 minutes, or one on the spot. On an account without a factor, the first factor and code-key changes need decision 8's mailbox proof instead. A verified passkey registration and a confirmed authenticator-app enrolment count as a check: each sets the session's `factor_checked_at` and adds the factor to its `auth_methods`, so adding the authenticator app right after a passkey needs no second prompt. Removing the last factor says plainly that the emailed code alone will then sign in.
- **Sessions at a first factor.** An account gains a first factor whenever it goes from no factor to one, including after removal of the last factor or a reset. When an ordinary owner session adds that factor, the transaction keeps that session and ends every other owner session on the account. During recovery, the system replaces the recovery session with a new owner session. The transaction holds the tenant row, which a consent and a code exchange also take first, so each of them finishes before the change or finds the session or the code ended. The transaction also ends every approved app authorization whose code no app has exchanged yet, whichever session approved it, and that app asks again. A request that still waits for approval stays, because only a session that is still open can approve it. Connected apps, service credentials, access-log codes and access-log sessions stay: adding a factor is ordinary use, and ending them would stop working assistants. The owner disconnects an app on Home.
- **Notices.** Each change below queues one email to the account address, through the outbox, in the transaction of the change. The email names the change, its time and the factor's name, says what to do if the owner did not make it, and links Home (§4.6). The changes are: a passkey or authenticator app added or removed, an authenticator app locked, a recovery, a code key added, replaced or revoked, and a counter refusal. The notice for a first factor on an account without one says what an owner who did not add it faces: this change offers no remedy, because whoever added it now controls sign-in, and a reset is an open decision for a later change (decision 9).
- **Events.** Content-free operational events: `access.passkey.signed_in`, `access.passkey.refused`, `access.second_step.passed`, `access.second_step.refused`, `access.factor.added`, `access.factor.removed`, `access.factor.locked`, `access.email_check.passed`, `access.email_check.refused`, `access.recovery.completed`, `access.recovery.refused`, `access.code_key.changed`, `access.passkey.counter_refused`, `access.ceremony_proof.refused`.
- **The operator's unlock** also clears second-step budgets that authenticator-app misses spent. It removes no factor, skips no second step, unlocks no authenticator app and resets no count.

### 13. Data

One additive migration (0112), shipped in the preparatory release (decision 14):

- `exomem_passkeys`: unique credential ID, index on tenant for active rows, PRF enabled as yes, no or unknown, revoked time and cause.
- `exomem_totp_authenticators`: at most one active per tenant; secret envelope, last accepted step, consecutive misses, locked time.
- `exomem_code_keys`: ID, kind `recovery` or `contact`, version, 32-byte public key, revoked time; at most one active per kind and tenant.
- `exomem_sign_in_pending`: secret digest, tenant, form nonce, tries, recovery challenge, expiry.
- `exomem_recovery_sessions`: tenant, session and CSRF digests, methods, created, expiry, revoked and `sign_in_check_used_at` times.
- `exomem_session_email_checks`: an owner or a recovery session (exactly one), code digest, tries, expiry, passed and used times.
- `exomem_sign_in_used_challenges`: challenge digest, expiry.
- `exomem_tenants`: `webauthn_user_handle`, `factors_pending_since`.
- `exomem_sessions`: `authenticated_at`, `auth_methods`, `factor_checked_at`, `factor_check_misses`, `sign_in_check_used_at`.
- A `BEFORE INSERT` trigger on `exomem_sessions`. It locks the tenant row `FOR SHARE` and refuses every owner session while the tenant is pending enrolment. Otherwise it refuses an owner session for a tenant with an active passkey or an authenticator app, locked or not, unless `auth_methods` names a passkey or the authenticator app. A tenant with `marketplace_reviewer_purpose` is exempt, as reviewer sessions are today; the trigger reads that column from the row it locks. It reads the two factor tables by their tenant indexes.
- **Lock order.** Recovery, factor enrolment and every path that inserts an owner session lock the tenant row `FOR UPDATE` before they read factors or insert the session, so a recovery and a session insert never interleave. The enrolment that ends pending enrolment clears `factors_pending_since` before it inserts the owner session.
- **Rotation.** A session rotation copies `authenticated_at`, `auth_methods`, `sign_in_check_used_at`, `factor_checked_at` and `factor_check_misses`. A session from before the account's first factor therefore cannot rotate into a new owner session, and a rotated session regains no mailbox proof, no factor check and no spent budget.

The feature release adds migration 0114 and leaves 0112 as shipped. An authenticator-app enrolment that the owner has not confirmed is a row with `confirmed_at` unset and an expiry 10 minutes ahead; only a confirmed app counts as a factor, and the maintenance job prunes expired unconfirmed rows.

`scripts/exomem-cloud-grants.sql` grants the gateway `SELECT (factors_pending_since)` on `exomem_tenants`, which the `SECURITY INVOKER` predicate reads.

Account deletion's scrub deletes the account's rows in all the new tables.

### 14. Rollout and existing accounts

**Preparatory release first.** Before any account can enrol, a release ships migration 0112 with its session trigger (decision 13), and two rules in the code. Every path that would create an owner session refuses an emailed code alone for an account that holds an active passkey or authenticator app or is pending enrolment, and says that sign-in for it is unavailable for now. An email change for such an account is refused with the same words. The trigger is the guarantee, because it also covers a path that the code misses. The code's refusal is the backstop that gives the readable answer. That release offers no enrolment, so no account matches yet.

A rollback of the feature release then lands on a build that still refuses. Such an account cannot sign in on that build until the next roll forward. A short lockout of those accounts replaces a silent downgrade to the emailed code alone, and the runbook says so. On the preparatory build, an account without a factor changes its email with the session alone, as today; the runbook says so. The runbook also forbids a rollback below the preparatory build: an older build meets the trigger's refusal as an unexplained error, and changes any account's email with the session alone.

**The switch.** `EXOMEM_SIGN_IN_FACTORS` is `off` (default) or `on`. `on` shows passkey sign-in on the email step, the recommendation and first-factor enrolment. `off` hides all three for accounts that never held a factor. For an account that holds a factor or is pending enrolment, every rule of this change applies whatever the switch says, the enrolment that pending enrolment needs included. Turning the switch off must never make an emailed code alone enough for such an account, nor strand it without enrolment.

The switch may also name accounts by tenant ID, comma-separated. It is then on for those accounts alone, so the trial on real devices runs on the real address while everyone else signs in as before. The email step knows no account. It therefore shows passkey sign-in only when the address of the page carries `passkey=trial`: `/exomem/sign-in`, `/exomem/setup` and `/exomem/authorize`, the page in an app's window. Nothing that the page hands on carries the mark. That address is no secret. While the switch names any account, `/api/exomem/access/passkey/options` answers everyone, because no account is known there yet. `/api/exomem/access/passkey` learns the account from the passkey, and refuses an account that the switch does not name. Its answer is the one that any refused passkey gets. An "unknown passkey" would make the page tell the passkey's provider to forget a passkey that still works as the second step. A value that is neither `on` nor a tenant ID names nobody.

Existing accounts hold no factor, so they sign in as today until their owner adds one.

### 15. Load and latency

At the 10,000-tenant target the factor tables hold at most about 100,000 passkeys, 10,000 authenticator apps and 20,000 code keys, plus revoked rows that account deletion removes. Every lookup is by a unique or indexed key. No list is unbounded (ten active passkeys, one authenticator app, two active code keys).

- **Sign-in options:** one rate-limit write. Second-step and registration options: that plus one indexed read. All options routes are rate-limited per network address. The page asks for new options only after an expired challenge.
- **A passkey sign-in:** one transaction of at most four statements (insert the used challenge, find the credential with its tenant and lock the tenant row with `FOR UPDATE OF`, update the counter, create the session) and one signature check. The credential lookup takes decision 13's tenant lock itself, which is simpler than a fifth statement.
- **The second step:** the same, plus the pending row.
- **The token lookup** keeps its one statement: the pending-enrolment test reads the tenant row that the shared predicate already reads by primary key.
- **A new owner session:** the trigger adds three indexed reads to each session insert, the first of them the tenant row's share lock.
- **Budget:** p95 server time under 300 ms for every new route, measured with the existing per-route events. The code route keeps its 600 ms floor. The new routes need no floor: a passkey response reveals nothing about an address, and the second step answers only someone holding the pending cookie.

### 16. Libraries

- **Passkeys:** `@simplewebauthn/server` 14.1 and `@simplewebauthn/browser` 14.0 (MIT). They cover option generation with extensions and hints, response verification for every attestation and algorithm, conditional mediation, client capabilities and the signal methods. Their verify functions take the expected challenge from the caller, so decision 4's format fits. Our gap: storage, the challenge format, the policy, account binding, budgets, the email check and recovery. Cost: two dependencies on a release line that follows Node LTS (Node 22 or later). The server package brings X.509 and ASN.1 parsers that attestation `none` does not use.
- **The closest whole-product option** is a hosted or library identity product (Auth0, Clerk, Stytch, WorkOS, Hanko, Better Auth's passkey plugin). Each would take over the session or identity schema that the Exomem-owned OAuth server, the device-cookie budgets and the keys side's ceremonies depend on. The hosted ones would also put a third party in every sign-in. Better Auth's plugin wraps the same `@simplewebauthn` packages.
- **TOTP:** `otpauth` 9.6 (MIT). Its only dependency, `@noble/hashes`, is already in the project. Our gap: replay tracking, budgets, secret encryption and enrolment. `otplib` 13 needs six packages for the same job.
- **Code keys and proofs:** `@noble/hashes` and `@noble/ed25519` in the browser, Node's `crypto` on the server. Both are already in use. RFC 8785 canonical JSON needs a small serializer or the `canonicalize` package (Apache-2.0, no dependencies); task 6.2 picks one. No other new dependency.

## Risks

- **The mailbox is still the way in for accounts without a factor.** Someone who holds the mailbox of such an account can still take it: the emailed code gives an owner session, which can add a factor and change the address at once. The recommendation says so.
- **A session stolen within 10 minutes of its sign-in** on an account without a factor can spend the sign-in's mailbox proof on a passkey. That locks the owner out permanently, until Open question 1 is settled, and the factor check that the registration records then lets the thief change the address. The keys side's lock turn-on is not exposed: it takes a fresh emailed code (decision 8).
- **An owner without a factor who lost the mailbox** cannot change the address: the change needs a fresh code from that mailbox (decision 8).
- **Losing every factor and every code loses the sign-in account.** This change offers no reset (decision 9). Home says so before the first factor is saved.
- **A sign-in assertion captured on an expected origin** can be redeemed from another browser within its challenge's hour, because a sign-in challenge binds no browser (decision 4). The used-challenge table stops a second redemption.
- **A passkey-only account in a window that cannot run WebAuthn** cannot use its passkey there. The step names another browser, and only recovery works in that window. Decision 11 states the hosts, and task 9.8 proves them.
- **One notice address.** Notices go to the mailbox that the emailed code proves. SP 800-63B-4 §4.6 wants a second notice address; deferred below.
- **A locked authenticator app** after 100 misses by someone who holds the mailbox forces the owner onto a passkey or recovery, and blocks the keys side's TOTP-gated ceremonies meanwhile (decision 5).
- **Recovery disconnects every assistant app.** The owner connects each again after adding a factor. Service credentials stay and resume after the new factor.
- **A rollback after enrolment** locks factor accounts out until the next roll forward (decision 14).
- **Operator reads of authenticator-app secrets.** The operator holds the secret key. A passkey has no such exposure.
- **Cross-repository formats.** The keys side must adopt decision 6 and decision 10's argument encoding and proof message byte for byte. The shared vectors catch a drift in either repository.
- **Archive order.** This change modifies "An owner's sign-in code signs in only the window that asked", which `make-sign-in-code-only` adds, so it archives after that change.

## Open questions

1. Should a later change offer an operator-free reset after the loss of every factor and code? Owner decision; this change offers none (decision 9).
2. Should the account keep a second notice address, so that a notice also reaches someone the mailbox holder does not control? Deferred.
3. Should adding an app grant need a recent factor check when the account has a factor? Deferred: today a stolen session can already add one, and this change does not widen that.

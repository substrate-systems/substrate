## Why

Evermatter Cloud signs a person in with a six-digit code sent to their email (change `make-sign-in-code-only`). Whoever can open that mailbox can sign in. Nothing else protects the account, and the person cannot add anything that would.

Three needs follow from that:

1. People want a stronger way in that is also quicker: a passkey on their phone or computer (Windows Hello, a Mac or iPhone fingerprint or face, Android), or a hardware security key such as a YubiKey.
2. Some windows cannot run a passkey, and some people prefer an authenticator app. A time-based code from an authenticator app (TOTP) gives them a second factor too.
3. The tenant lock (change `make-cloud-cells-operator-resistant` in the Evermatter repository, branch `spec/customer-held-keys`, called "the keys side" below) unlocks a cell with a passkey and recovers it with a recovery code. It needs one passkey credential for both sign-in and its unlock, passkeys it can revoke and look up, an authenticator-app check, an emailed-code check inside a session, a recovered account that reaches no cell until a new factor, and one code-key derivation that both repositories share.

## What Changes

- **Passkeys of every kind.** An owner can add up to ten passkeys on Home: platform passkeys and FIDO2 security keys. Each has a name, shows when it was added and last used, and can be renamed or removed. Ceremonies use the relying party `evermatter.ai` and accept every authenticator (attestation `none`). Registration asks whether each passkey supports PRF, without input, so it can later serve the keys side's unlock.
- **A passkey signs in on its own** when it verifies the user. The sign-in email field offers saved passkeys through autofill, and a "Sign in with a passkey" button covers security keys and a phone's QR code. A key that cannot verify the user, such as a U2F-only key, works only after the emailed code.
- **Authenticator apps are optional.** An owner can add one. Home recommends what the account lacks after sign-up and when the owner turns on the tenant lock, says why, and lets the owner skip.
- **Second step.** An emailed code alone signs in only an account with no factor. For any other account, a correct emailed code opens a second step in the same window: a passkey or the authenticator app's code. This covers an app's sign-in window and an invitation, which an existing owner's account admits only after the second step.
- **An account without a factor proves its mailbox.** On such an account, adding the first passkey or authenticator app, or changing a code key, needs a fresh emailed code in that session. The session's own emailed-code or invitation sign-in counts for 10 minutes, so a new owner gets no second email. An email change needs a fresh code from the current address, which no sign-in replaces. An owner without a factor who lost the mailbox therefore cannot change the address. Later changes need a recent passkey or authenticator-app check, which adding a passkey or an authenticator app also records.
- **Bounded tries.** Authenticator-app tries at the second step draw the code-miss budgets. Checks under an owner session draw that session's own budget, so a stranger cannot spend it. After 100 consecutive misses the app locks and the account stays gated.
- **Recovery.** A recovery code, or an optional contact code for a trusted person, recovers the account from the second step: the emailed code proves the mailbox, and the client signs a challenge with a key derived from the code. Recovery removes every passkey, the authenticator app, every owner session and every app connection, because a thief's connections cannot be told apart from the owner's. Service credentials, which only operators issue, stay. The account is then pending enrolment: its apps and service credentials reach no cell, and every emailed code gives only a recovery session, in a table and cookie of its own, until the owner adds a passkey or an authenticator app.
- **Code keys.** Sign-in stores no code and no hash of one, only an Ed25519 public key that the client derives from the code, the tenant ID and a version. One derivation, with shared test vectors, serves both repositories. A replaced code stops working at once.
- **No reset in this change.** An operator-free reset after the loss of every factor and code is an open owner decision for a later change. Until then, losing every factor and code loses access; the design's risks say so, and Home says so before the first factor. No operator path removes a factor.
- **Interface for the keys side.** Sign-in finds, lists and revokes passkeys, completes a re-key by revoking passkeys and replacing code keys, changes code keys, checks an authenticator-app code, runs an emailed-code check in a session and reports how a session authenticated. Each change needs the keys side's ceremony proof. Sign-in verifies the proof against the ceremony key of the account's cell, once and before its expiry, over a message that binds the operation, the cell, the session and a canonical hash of the arguments. The keys side's lock turn-on keeps its own fresh emailed code.
- **Notice.** Every factor change, recovery and code-key change sends the owner an email and records a content-free event.
- **Rollout.** A preparatory release, before any enrolment, refuses an emailed code alone for an account with a factor or pending enrolment, in the code and by a database trigger on new owner sessions, and refuses such an account an email change, so a later rollback still refuses. One setting then turns on enrolment and passkey sign-in.

## Capabilities

### Modified Capabilities

- `exomem-hosted-access`: passkey sign-in, ceremony challenges, same-origin factor routes, the second step, invitations for existing owners, authenticator apps and their budgets, the shared code-key derivation, recovery, pending enrolment, the mailbox proof for an account without a factor, the interface for the keys side and its proofs, notices and the rollout. "An owner's sign-in code signs in only the window that asked" (added by `make-sign-in-code-only`) signs in at once only an account without a factor.
- `exomem-home`: Home recommends a passkey and an authenticator app, and lists and manages factors and code keys.
- `exomem-hosted-mcp-oauth`: an app's authorization resumes after a passkey sign-in or the second step, and an existing owner's invitation waits for the second step.
- `exomem-account-email`: an account with a factor confirms an email change with it; an account without one confirms it with a fresh code from the current address.

## Impact

- New dependencies: `@simplewebauthn/server` and `@simplewebauthn/browser` (passkey ceremonies), `otpauth` (TOTP), and an RFC 8785 canonical JSON serializer or a small local one. Code keys use `@noble/ed25519`, `@noble/hashes` and Node's `crypto`, which the project already uses.
- New migration, shipped first: passkeys, authenticator apps, code keys, pending second steps, recovery sessions, session email checks, used challenges, the account's WebAuthn user handle and pending-enrolment time, session columns for how and when it authenticated, and a trigger that refuses an owner session without the second step.
- New: `src/lib/exomem-hosted/sign-in-factors.ts` (the keys side's interface), passkey, second-step, email-check and recovery routes under `/api/exomem/access/`, and factor routes under `/api/exomem/account/`.
- Changed: the code route and the invitation redeem route (second step), the sign-in journey (autofill, passkey button, second step), Home (security card, recommendation, recovery view), the email-change request, the shared tenant predicate (pending enrolment), `scripts/exomem-cloud-grants.sql`, the outbox (notice emails), `rate-limit.ts`, `observability.ts`, the account-deletion scrub, `docs/runbooks/exomem-cloud-operations.md`.
- New settings: the rollout switch, the relying party ID and expected origins, and the key ring that encrypts authenticator-app secrets.
- Order: a preparatory release ships the refusal first. This change archives after `make-sign-in-code-only`, and its passkey ceremonies switch on only after the app pages serve on `evermatter.ai` (`move-cloud-to-evermatter-hosts` task 4.4). The keys side must adopt the code-key derivation, the argument encoding, the proof message and their vectors.

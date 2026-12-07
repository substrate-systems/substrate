## 1. Data

- [ ] 1.1 Migration `0116_exomem_sign_in_resets.sql`: the resets table (design decision 7) with its one-waiting-per-tenant partial unique index and its `interval '168 hours'` CHECKs; replaced CHECKs for the passkey revoke cause (`reset`) and the six outbox kinds; the account-deletion scrub
- [ ] 1.2 The three AFTER cancel triggers with decision 3's predicates and `WHEN` clauses: owner-session insert whose methods include `passkey`, `totp` or `code_key` and whose `authenticated_at` is later than `requested_at`; a `factor_checked_at` change to a time later than `requested_at`; a recovery-session insert or `auth_methods` update that adds `code_key`. Each locks only the waiting reset row
- [ ] 1.3 Grants in `scripts/exomem-cloud-grants.sql`, including the gateway role's read of the resets index columns
- [ ] 1.4 Postgres integration tests: one waiting reset per account; each trigger cancels on its proof; an emailed-code recovery session, a rotation and a proof made before the start do not cancel; a finish and a passkey sign-in, and a finish and a `factor_checked_at` update without the tenant lock, in two connections each commit exactly one outcome

## 2. Server

- [ ] 2.1 `KeysSideRecords.wired` (false on `NO_KEYS_SIDE_RECORDS`); start and finish refuse unless wired and lock off
- [ ] 2.2 `sign-in-reset.ts`: start, Home cancel, cancel-page cancel with and without a proof, finish (decision 6, every step), expiry, cool-downs
- [ ] 2.3 The cancel page's proofs: per-network-address bounds in `rate-limit.ts`, no shared budget; app codes follow the replay rule and the lock counter, and, while a reset waits, a locked app's correct code cancels on the cancel page, the second step and the recovery view without a session
- [ ] 2.4 Routes under `/api/evermatter/access/reset/**` (start, finish, cancel page GET and POST) and the Home cancel route; the cancel page GET changes nothing; owner routes keep the same-origin and CSRF rules
- [ ] 2.5 `EXOMEM_SIGN_IN_RESET` (off): refuses start and finish, never cancel
- [ ] 2.6 The lifecycle sweep, in bounded statements with unique dedupe keys: reminder 24 h before due, due notice, expiry, and the email and event for every ended reset whose `notified_at` is unset
- [ ] 2.7 The six emails; the owner-proved cancel's notice says to change the account email; content-free events
- [ ] 2.8 Announce the passkey revoke cause `reset` to the keys side (as `add-sign-in-passkeys` task 10.2 did)

## 3. Gateway and cell

- [ ] 3.1 The token lookup returns the waiting reset's times from the resets table's partial index in its one statement; the gateway composes the `account` notice (`scheduled` before due, `active` after) and sends it first
- [ ] 3.2 Evermatter repository: the cell accepts the `account` notice kind and relays it like the others

## 4. Pages

- [ ] 4.1 Sign-in: "Lost everything?" on the second step and the recovery view; start, waiting, too-early, finish and refused (lock, cool-down, setting) states
- [ ] 4.2 The cancel page: reset times, "I have my passkey, app or code" with each proof, "Cancel the reset", the finished and expired states
- [ ] 4.3 Home: waiting reset with "Cancel the reset", cancelled-by-sign-in notice with the advice to change the email, the loss warning's reset wording, the disconnected-apps list after a finish
- [ ] 4.4 Follow-ups from the PR #420 review: spent session focuses Cancel and hides resend; a failed first send keeps the focus; the app step's message line is a live region; Home shows its own locked-app line instead of the server message; one focus helper replaces the four; the check step focuses "Use your passkey" before the app field; the unknown-passkey line does not say "another one" when none is left
- [ ] 4.5 Check every new state at 1440 × 900 and 390 × 844, light and dark, with keyboard, screen-reader names and reduced motion

## 5. Proof

- [ ] 5.1 End-to-end: start, owner signs in with a passkey, reset cancelled, notices sent; start, seven days pass, finish, the account without a factor adds a passkey; a due reset expires
- [ ] 5.2 Real-model check: an assistant connected to a tenant with a waiting reset relays the `account` notice once, before and after the due time
- [ ] 5.3 Commit `scripts/measure-sign-in-factor-load.ts` (from `add-sign-in-passkeys` task 9.10) and measure the session insert and the token lookup against the base on the same host and instrument

## 6. Delivery

- [ ] 6.1 Runbook: the reset, its setting and preconditions, its notices, how to read a waiting reset, and why the operator cannot finish or cancel one for the owner
- [ ] 6.2 User note
- [ ] 6.3 The owner turns the setting on after the keys side wires its records and every running cell reports a version that accepts the `account` kind
- [ ] 6.4 Archive after `add-sign-in-passkeys`

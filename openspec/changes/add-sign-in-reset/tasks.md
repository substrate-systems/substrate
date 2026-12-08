## 1. Data

- [x] 1.1 Migration `0116_exomem_sign_in_resets.sql`: the resets table (design decision 7) with its one-waiting-per-tenant partial unique index and its `interval '168 hours'` CHECKs; replaced CHECKs for the passkey revoke cause (`reset`) and the six outbox kinds; the account-deletion scrub
- [x] 1.2 The three AFTER cancel triggers with decision 3's predicates and `WHEN` clauses: owner-session insert whose methods include `passkey`, `totp` or `code_key` and whose `authenticated_at` is later than `requested_at` or is the transaction's own `now()`; a `factor_checked_at` change to a time later than `requested_at`; a recovery-session insert or `auth_methods` update that adds `code_key`. Each locks the waiting reset row, and an owner-proved cancel the tenant row through the block trigger; `owner_proved` is a generated column of `cancel_reason`, set nowhere by hand
- [x] 1.3 Grants in `scripts/exomem-cloud-grants.sql`, including the gateway role's read of the resets index columns
- [x] 1.4 Postgres integration tests: one waiting reset per account; each trigger cancels on its proof; an emailed-code recovery session, a rotation and a proof made before the start do not cancel; the block trigger sets `sign_in_reset_blocked_at` on an owner-proved cancel; a real passkey sign-in that waits on a finish's tenant lock is refused, because the locked lookup rechecks revocation

## 2. Server

- [x] 2.1 `KeysSideRecords.wired` (false on `NO_KEYS_SIDE_RECORDS`); start and finish refuse unless wired and lock off
- [x] 2.2 `sign-in-reset.ts`: start, the Home lift on a fresh factor check, cancel-page cancel with and without a proof, finish (decision 6, every step), expiry, the sticky block
- [x] 2.3 The cancel page's cancel-only proofs (app code, code-key signature) against the typed email: per-network-address bounds in `rate-limit.ts` only — never the account's code-miss budget or the app's lock counter — identical answers for a wrong proof, an unknown address and no waiting reset, an app code still spending its time step, and a locked app's correct code cancelling on the cancel page without a session
- [x] 2.4 Routes under `/api/evermatter/access/reset/**` (start, finish, and the cancel-page proofs) and the Home `allow` route on a fresh factor check; owner routes keep the same-origin and CSRF rules
- [x] 2.5 `EXOMEM_SIGN_IN_RESET` (off): refuses start and finish, never cancel
- [x] 2.6 The lifecycle sweep, in bounded statements with unique dedupe keys: reminder 24 h before due, due notice, expiry, and the email and event for every ended reset whose `notified_at` is unset
- [x] 2.7 The six emails; the owner-proved cancel's notice says to change the account email; content-free events
- [ ] 2.8 Announce the passkey revoke cause `reset` to the keys side (as `add-sign-in-passkeys` task 10.2 did), and ask the keys side for the `wired` contract: records that are real; a lock-on write that takes the tenant row `FOR UPDATE` and re-checks its session and passkeys under it — the finish's lock read is atomic against a lock turning on only under that precondition; when the lock state lands in this database, a trigger on that write in the same migration that cancels a waiting reset with reason `lock`, so there is never a lock state without its cancel (design decision 1); and code-key versions numbered in sequence from 1, so the active key lands inside the cancel page's fixed window of versions 1–128

## 3. Gateway and cell

- [x] 3.1 The token lookup returns the waiting reset's times from the resets table's partial index in its one statement; the gateway composes the `account` notice (`scheduled` before due, `active` after) and sends it after an active incident, before maintenance
- [ ] 3.2 Evermatter repository: the cell accepts the `account` notice kind and relays it like the others

## 4. Pages

- [x] 4.1 Sign-in: "Lost everything?" on the second step and the recovery view; start, waiting, too-early, finish and refused (lock, block, setting) states
- [x] 4.2 The cancel page: the typed email plus the app-code and code-key proofs, "Cancel the reset" and the cancelled state — no reset times and no finished or expired states, because the tokenless page must not tell reset states apart; the second step and the recovery view link to it while a reset waits
- [x] 4.3 Home: waiting reset with its factor-check affordance, cancelled-by-sign-in notice with the advice to change the email, the loss warning's reset wording, the disconnected-apps list after a finish
- [x] 4.4 Follow-ups from the PR #420 review: spent session focuses Cancel and hides resend; a failed first send keeps the focus; the app step's message line is a live region; Home shows its own locked-app line instead of the server message; one focus helper replaces the four; the check step focuses "Use your passkey" before the app field; the unknown-passkey line does not say "another one" when none is left
- [ ] 4.5 Check every new state at 1440 × 900 and 390 × 844, light and dark, with keyboard, screen-reader names and reduced motion

## 5. Proof

- [x] 5.1 End-to-end: start, owner signs in with a passkey, reset cancelled, notices sent; start, seven days pass, finish, the account without a factor adds a passkey; a due reset expires
- [ ] 5.2 Real-model check: an assistant connected to a tenant with a waiting reset relays the `account` notice once, before and after the due time
- [x] 5.3 Commit `scripts/measure-sign-in-factor-load.ts` (from `add-sign-in-passkeys` task 9.10) and measure the session insert, the factor-check update trigger, the owner-proved block write and the token lookup against the base on the same host and instrument — accepted 2026-12-08: within budget; results kept privately

## 6. Delivery

- [x] 6.1 Runbook: the reset, its setting and preconditions, its notices, how to read a waiting reset, and why the operator cannot finish or cancel one for the owner
- [ ] 6.2 User note
- [ ] 6.3 The owner turns the setting on only after all seven of decision 8's preconditions hold — the same list as decision 8: the keys side's records are wired (real records, not the placeholder), the keys side confirms its lock-on write takes the tenant row `FOR UPDATE` and re-checks its session and passkeys under it, the keys side's lock-state cancel trigger exists, the `reset` passkey-revoke cause is announced to the keys side, every running cell reports a version that accepts the `account` kind, task 5.2 has passed, and the owner has read design Risks
- [ ] 6.4 Archive after `add-sign-in-passkeys`

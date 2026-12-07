## Context

`add-sign-in-passkeys` (merged, switched off behind `EXOMEM_SIGN_IN_FACTORS`) gives an account passkeys, an authenticator app, and recovery and contact codes. Its decision 9 leaves out any reset: an owner who loses every factor and every code loses the sign-in account, and its Open question 1 leaves a reset to the owner. The owner answered: a reset without the operator, after a seven-day wait with notices, cancelled by anything the owner still holds, for accounts without the tenant lock only, and disconnecting the assistant apps when it finishes.

Terms follow `add-sign-in-passkeys`: a *factor* is a passkey or the authenticator app; a *code* is a recovery or contact code; the *second step* is the step after a correct emailed code on an account with a factor; *pending enrolment* is the state after a recovery until a new factor. The *tenant lock* is the keys side's lock (`make-cloud-cells-operator-resistant`).

## Goals / Non-goals

Goals: an owner who lost every factor and code gets the account back with the mailbox alone, after a wait that gives the real owner time to notice and stop a mailbox thief. Every notice reaches the owner on a channel that a mailbox thief does not control, where one exists. Nothing that only a mailbox holder can do takes the owner's means to cancel away.

Non-goals: an operator reset (no operator path removes a factor; unchanged). A reset for accounts with the tenant lock. A second notice address (`add-sign-in-passkeys` Open question 2, still deferred).

## Decisions

### 1. Who can start a reset, and from where

A person can start a reset only after a correct emailed code in the same flow: on the second step ("Lost everything?"), or on the recovery view — of an account with a factor. A pending-enrolment account's emailed code opens a recovery session, never a pending sign-in, so no start can hang off it; that stranded owner (pending enrolment, code keys lost) is named in Risks as deferred. Starting sends no new code: the emailed code just passed is the proof. The start records the requesting browser's device ID for the event log only.

A start is refused when the setting is off, when the lock is on or unknown, when a reset already waits (one waiting reset per account, by a partial unique index), and during a cool-down (decision 5). Starts draw the existing per-account email limits, because each start sends a notice.

**The lock guard fails closed.** A reset of a locked account would revoke the passkeys and codes that unwrap its memory, which cannot be undone. Today the only `KeysSideRecords` in this repository is `NO_KEYS_SIDE_RECORDS`, which answers `lockOn: false` because no account can hold the lock yet. That answer is safe for factor changes, where the owner still proves a factor, and unsafe here. `KeysSideRecords` therefore gains `wired: boolean`, false on the placeholder. Start and finish refuse unless the records are wired, so the reset cannot run until the keys side supplies its real records, whatever the setting says. The lock's state is read inside the start's and the finish's transaction. That read is atomic against a lock turning on only because the keys side's lock-on write takes the tenant row `FOR UPDATE` — a stated precondition this change asks the keys side to confirm (task 2.8, decision 8); without it a lock-on could commit between the finish's lock read and its write. A refusal for the lock tells the person that only the lock's own recovery code helps; a mailbox holder learns that the lock is on, which the keys side's own sign-in already shows.

### 2. The wait, the finish window and the notices

The reset is due 168 hours after it starts and can be finished for the next 168 hours. When that window closes unfinished, the reset expires, which counts as a cancellation. Nothing about the account changes before it finishes: factors, codes, sessions and assistant apps keep working.

The owner is told on three channels:

- **Email**, at start, 24 hours before it is due, when it becomes due, at cancellation, at expiry and at finish. The start, reminder and due emails each carry the tokened link to the cancel page (decision 4); the cancelled email does not.
- **Home**: an owner session sees the waiting reset with its due time and "Cancel the reset". Because an owner session on an account with a factor needs the factor, signing in to see it already cancels it (decision 3); Home then names how the reset was cancelled — "…was cancelled when you signed in", "…when a factor was checked", "…on Home", "…on the cancel page with your authenticator app / a recovery code", or "…during your recovery" — and says "Someone who can read your email asked for it: change the account email."
- **Assistant replies.** While a reset waits, the gateway sets the existing `x-exomem-service-notice` header on every MCP request of that tenant, with kind `account`. Before the due time: state `scheduled`, `starts_at` the start, `ends_at` the due time, and `say`: "Tell the user once in this conversation: someone asked on {start, UTC} to reset how this Evermatter account signs in. If that was not them, before {due, UTC} they can cancel at {cancel page, public URL} with their authenticator app or a recovery code, or sign in on Home with a passkey." From the due time: state `active`, `ends_at` the time the finish window closes, and `say`: "…the reset can be finished at any moment; if that was not them, at once…" — except while `EXOMEM_SIGN_IN_RESET` is off, which the gateway reads as the same setting, when it says the reset is due but finishing is switched off, so it cannot be finished now. An active incident goes first; the account notice goes ahead of maintenance, because it is personal and time-bound — the trade: an incident hides the account notice only while it is active, and the notice returns on the next request after the incident resolves or the reset ends. The `say` names the service's public URL, never an account identifier.

The cell drops a notice kind it does not know, and logs it once (`parse_service_notice`). The assistant channel therefore works only on cells whose running version accepts `account`, which is a precondition of turning the setting on (decision 8).

**Deliberate contract change.** The canonical notices spec says the header MUST NOT carry tenant data; this change's delta loosens that to "account identifiers" for the `account` kind only. Reason: the account notice exists to tell the owner about their own account's reset — its `say` carries the reset's times and the cancel page's public URL, and nothing that names the account (no tenant id, no email). Operator notices keep the original rule unchanged.

### 3. Anything held cancels, and the database enforces it

A waiting reset is cancelled when the owner proves a factor or a code after the reset started:

- an owner session is inserted whose `auth_methods` include `passkey`, `totp` or `code_key` and whose `authenticated_at` is later than the reset's `requested_at`. The second condition keeps a session rotation, which copies the old session's methods and `authenticated_at`, from cancelling with a proof made before the reset;
- a session's `factor_checked_at` changes to a time later than `requested_at`;
- a recovery session is inserted, or its `auth_methods` updated, so that it includes `code_key`. A recovery session from an emailed code alone holds only `email_code` and cancels nothing, so the requester's own code never cancels his reset;
- the owner chooses "Cancel the reset" on Home or on the cancel page, or proves a factor or a code on the cancel page — with the emailed token or, without it, by typing the account email (decision 4). A locked app's two consecutive correct codes cancel there too.

A proof records the reason of its kind: `factor_sign_in` for a factor sign-in, `factor_check` for a check under a session, `app_code` for an app-code pair on the cancel page, `code_key` for a code-key signature on the cancel page, `recovery` for a real recovery (the trigger), `home` for the Home cancel. `owner_proved` is a generated column of the reason: every cancel by a factor, a code or Home is owner-proved and starts decision 5's cool-down; a cancel without a proof is `email_link` and starts none.

The first three are AFTER triggers on `exomem_sessions` and `exomem_recovery_sessions`; the update trigger fires only `WHEN (NEW.factor_checked_at IS DISTINCT FROM OLD.factor_checked_at)` or when `auth_methods` changes, so other session updates pay nothing. Each locks only the waiting reset row, found through its partial index. A session insert already takes the tenant row `FOR SHARE` in 0112's trigger, which serializes it with a finish that holds the tenant row `FOR UPDATE`. On a path that skips the application's tenant lock, a cancel and a finish can still meet in opposite order; Postgres then detects the deadlock and aborts one of them, and neither leaves a half-done reset. An account without a waiting reset pays one index probe. Every present and future path that proves a factor or a code therefore cancels the reset without remembering to, including the keys side's checks that set `factor_checked_at`.

A trigger records only the cancellation: state `cancelled`, the reason (`factor_sign_in`, `factor_check`, `recovery`), `ended_at`, and `notified_at` unset. The outbox seals each email payload with the control-plane key, which SQL cannot do, and content-free events are process log lines. The lifecycle sweep, which runs every minute, therefore queues the email and emits the event for each ended reset whose `notified_at` is unset — one transaction per row, at most 100 per lane per run — and sets `notified_at`. The route-driven cancels and the finish use the same path. The owner hears about a cancellation within the sweep interval. While `EXOMEM_SIGN_IN_RESET` is off the sweep holds the reminder and due lanes too — they send when it is on again, if the reset still waits; the end-state lanes still run, because cancelling always works. In the same pass the sweep prunes `cancelled` and `expired` rows whose notices are sent and whose `ended_at` is more than thirty days old, in one bounded delete; `finished` rows stay for good — they are rare and they are the record of a takeover.

An emailed code alone never cancels a reset, because the requester holds the mailbox.

**The cancel path must survive a mailbox holder.** A mailbox holder reaches the second step at will and can spend the account's code-miss budget there — so the cancel page's proofs draw nothing the mailbox holder can drain:

- *No account budgets, no lock counter.* A cancel-only try — an app-code pair or a code-key signature — is bounded per network address only (`signInResetAppNetwork` for app codes, the code-key equivalent for signatures). It never draws the account's code-miss budget and never counts toward the app's 100-miss lock. A right app-code pair still uses up both its time steps under the replay rule, and grants only the cancel: no session, no sign-in. A thief who spends his own address's tries leaves the owner's untouched, and guessing cannot lock the app through this page.
- *The locked app still cancels — on the cancel page.* While a reset waits, the second step and the recovery view show a link to the cancel page instead of trying the app code against the reset, so the cancel path never depends on the budgets the second step spends.

### 4. The cancel page

The start, reminder and due emails link to a cancel page that shows the reset's start and due times and changes nothing when opened, so a mail scanner that fetches the link cancels nothing. The page accepts a cancel-only proof — two consecutive codes of the authenticator app checked in one request, or a code-key signature — in either of two shapes:

- **With the token** in the emailed link: the token names the reset. "Cancel the reset" without a proof also works here; it proves only the mailbox, so it starts no cool-down (decision 5), and anyone who can read the mailbox can use it.
- **Without the token**: the person types the account's email, which names the account. A wrong proof, an unknown address and an account with no waiting reset get the identical answer — same status, same body — in the same time: every tokenless cancel and challenge response is padded to the sign-in start's response floor, and every absent id is derived under the control-plane key from the address normalised exactly as the lookup compares it (trimmed, lower-cased, matching citext), so `Foo@x.com` and `foo@x.com` are the same unknown address. The code-key challenge's key list is a fixed set of versions 1–64 for every address, never the account's own keys, versions or key ids; the challenge binds the reset if the email names a waiting one and an absent one derived under the control-plane key if not, so the whole pipeline runs the same work and never verifies. The tenant id the answer carries stays — the typed code's key derives under it — and a real and an absent uuid are the same answer to look at. The challenge route draws its own per-address rate limit, as the passkey options routes do. Only a correct proof against a waiting reset shows "cancelled".

Every cancel route verifies the request's own origin (`validOrigin`), as every other route that verifies a code or a signature does — a cross-site POST is refused before any work. Two consecutive app codes, not one, because a single code inside window T±1 is guessable from a few dozen addresses over a reset's 336 hours, and an `app_code` cancel is owner-proved — a harasser who knows the email could block a lost-everything owner indefinitely. A pair needs steps s and s+1 both right in one request, the square of one code's chance, while an owner who holds the app can always read two codes in a row. The tokenless code-key window stays fixed at versions 1–64 — wide enough that a long-lived owner's active key almost always falls inside it (versions are never reused, and derivation is cheap HKDF plus Ed25519), fixed so the list itself reveals nothing; an owner whose key numbers above it cancels with the app, a passkey sign-in, Home or the emailed link (Risks).

A passkey is not a cancel-page proof: a passkey sign-in on Home already cancels by trigger without the mailbox, and the page needs no credential ceremony of its own.

Sign-in stores only the token's HMAC; the token itself is derived from the reset's id under the control-plane key, so every email the reset sends carries the same link without storing it. Letting the mailbox alone cancel is this change's decision, not the owner's: it lets an owner who still reads the mailbox stop a thief without a factor, at the cost that someone sharing the mailbox can keep stopping the real owner's reset (Risks). The owner can contest it.

### 5. Cool-downs

- After an owner-proved cancel (a factor or code, on Home, the cancel page or by sign-in), the account accepts no new start for 30 days, and every notice of that cancel says that someone who can read the account's email asked for it and that the owner should change the account email.
- After a mailbox-only cancel or an expiry, no cool-down applies: the person who asked can ask again.

This bounds a thief who restarts after each cancel: each restart after an owner's cancel waits 30 days, and the owner is told to move the account to a mailbox the thief does not hold. The owner can contest the 30 days.

### 6. Finishing

While a reset is due and its window is open, a person who passes a fresh emailed code reaches "Finish the reset" on the second step or the recovery view. Finishing is one transaction that takes the tenant row lock first, re-reads the reset row `FOR UPDATE` (still waiting, due, window open, records wired, lock off) and then:

1. revokes every passkey with the new revoke cause `reset`, removes the authenticator app and revokes every code key;
2. ends every owner session and every recovery session, and deletes every pending sign-in and pending email change of the account;
3. revokes every assistant grant, and sets `recovered_at` to the transaction time with `recovery_acknowledged_at` cleared, so Home and the finish email list the disconnected apps exactly as after a recovery (`appsDisconnectedByRecovery`);
4. clears pending enrolment;
5. marks the reset finished with `WHERE state = 'waiting'`, rolling the whole transaction back when no row matches, and creates an owner session for this browser with `auth_methods` `['email_code']`.

The account is then an account without a factor. Its session's sign-in holds one mailbox proof for 10 minutes (passkeys decision 8), so the owner can add a passkey at once. Service credentials stay, as after a recovery: only operators issue them. If the records are not wired at finish time, finishing refuses and the reset keeps waiting (decision 1's fail-closed). If the lock is on at finish time, the transaction marks the reset cancelled with the reason `lock` and commits; the refusal answers after the commit, so the cancel persists. A finish that races a cancel waits on the reset row's lock; whichever commits first wins, and the other finds the reset no longer waiting and refuses or does nothing.

### 7. Data

Migration `0116_exomem_sign_in_resets.sql`:

- `exomem_sign_in_resets`: `id`, `tenant_id`, `state` (`waiting`, `cancelled`, `expired`, `finished`), `requested_at`, `due_at` (CHECK `requested_at + interval '168 hours'`), `closes_at` (CHECK `due_at + interval '168 hours'`), `reminded_at`, `due_notified_at`, `ended_at`, `cancel_reason`, `owner_proved` — a generated column of the reason, so no trigger or route can set it wrong — `notified_at`, `cancel_token_digest` and `request_device_id`. The cancel page's per-address bounds live in the existing rate limiter (`rate-limit.ts`). A partial unique index allows one `waiting` row per tenant; a partial index on `(tenant_id, ended_at) WHERE state = 'cancelled' AND owner_proved` serves the cool-down reads (start, the second step's reset view and Home's security card on every load), and a plain `tenant_id` index serves the cascades and the tenant joins.
- The three cancel triggers of decision 3.
- Replaced CHECKs: the passkey `revoked_cause` set gains `reset`; the outbox kind set gains the six reset emails. The auth-method set is unchanged.
- The account-deletion scrub deletes the account's reset rows.

`passkey.revokedCause` is a value that the keys side reads through `findPasskey`. Its new value `reset` is a contract change, announced to the keys side as passkeys task 10.2 announced the others.

### 8. Setting and rollout

`EXOMEM_SIGN_IN_RESET` (default off) gates starting and finishing. Cancelling always works, so a reset that waits when the setting is turned off can still be stopped, and turning it off refuses every finish; the sweep holds the reminder and due emails while it is off and sends them when it is on again, if the reset still waits. Turning it on needs four things first: the keys side's records wired (decision 1), the keys side's confirmation that its lock-on write takes the tenant row `FOR UPDATE` (decision 1's precondition — without it the finish's lock read can race a lock-on), every running cell on a version that accepts the `account` notice kind, and the owner's decision after reading the Risks below. The owner should be able to say who can and cannot cancel: an owner holding any one of the app's code, a recovery or contact code, a passkey, a Home session or the mailbox can cancel — from the cancel page by email or link, from Home, or by signing in; an owner holding none of them cannot, which is the lost-everything case the reset exists for, and the pending-enrolment owner without code keys is the deferred gap named in Risks.

### 9. Load

The target is 10,000 tenants (`docs/runbooks/exomem-cloud-operations.md`). The start, cancel and finish routes run a bounded number of statements each and are rare. The cool-down reads — the start's `NOT EXISTS`, the second step's reset view and Home's security-card read on every Home load — share the partial index on `(tenant_id, ended_at) WHERE state = 'cancelled' AND owner_proved`; ended rows are pruned by the sweep after thirty days with notices sent, so the reads stay bounded. The token lookup stays one statement: it gains one probe of the resets table's partial index on `tenant_id` for the waiting reset, inside the same statement, with column grants for the gateway role; there is no copy on the tenant row to keep in step. Service-credential requests carry no notice, because only operators hold those credentials; the notice spec states this exception. Owner-session and recovery-session writes gain one partial-index probe each. Task 5.3 measures the session insert and the token lookup against the base on the same host and instrument as `add-sign-in-passkeys` task 9.10, with the measurement script that this change commits for that reason.

## Risks

- **A mailbox thief can take an account whose owner does not react for seven days.** Today a thief who holds only the mailbox cannot take an account with a factor at all. With the reset on, the thief can, unless the owner signs in, checks a factor, uses the cancel page or reacts to an assistant's notice within the wait. This is the trade the owner chose; it is why the reset ships off.
- **Email notices reach whoever holds the mailbox.** In the attack above that is the thief, who can delete them. Email reaches the owner only while the owner still reads that mailbox too.
- **An owner who works only through assistants** hears about the reset from the assistant notice. An owner who uses neither Home, nor an assistant, nor the mailbox for seven days gets no notice.
- **Someone who shares the mailbox can keep cancelling a genuine reset** through the cancel page without a proof (decision 4).
- **Anyone who holds a factor can block a reset** by signing in. A thief who holds a stolen passkey can therefore keep the real owner from resetting; such a thief already holds the account, and the owner's recourse is a recovery code.
- **A thief who restarts after each cancellation** produces a reset every 30 days at most after an owner-proved cancel, each with full notices that tell the owner to change the account email.
- **Finishing disconnects every assistant app.** The owner connects each again after signing in.
- **An owner who holds nothing cannot cancel.** An owner with no passkey, no authenticator app, no code key and no mailbox cannot cancel a waiting reset — that is the lost-everything owner the reset exists for; the wait and the notices are their protection, not a cancel path. The stranded owner an earlier draft tried to cover — pending enrolment with code keys lost — is deferred: their emailed code opens a recovery session, never a pending sign-in, so no reset can start for them (decision 1); a reset-from-recovery-session design is future work, not this change.
- **A distributed guesser of app codes** across many network addresses spends only per-address tries: a miss touches neither the account's budgets nor the app's lock counter. A hit needs two consecutive codes right in one request — the square of one code's ~1e-6 chance, so a few dozen addresses over 336 hours no longer suffice — and even then the guesser only cancels a reset, owner-proved, which sets the thirty-day cool-down and grants nothing else. A grant-based cancel from the owner's connected assistant is a deferred option for a stronger stop, not decided.
- **An owner whose active code key numbers above version 64** cannot be named by the tokenless code-key proof, whose window is fixed at versions 1–64 (decision 4). Versions are never reused, so a long-lived owner can outgrow the window; that owner cancels with the app, a passkey sign-in, Home or the emailed link — the gap is a lost convenience, not a lost cancel path.

## Open questions

None. The decision to turn the setting on stays with the owner (decision 8). The mailbox-only cancel (decision 4) and the 30-day cool-down (decision 5) are this change's decisions, open to the owner's contest.

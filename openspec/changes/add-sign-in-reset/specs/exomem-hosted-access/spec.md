## ADDED Requirements

### Requirement: A reset starts only after the emailed code, without the tenant lock

The system SHALL let a person start a reset only after a correct emailed code in the same flow, on the second step or the recovery view, for an account with a factor. It SHALL refuse unless the keys side's records are wired and report the tenant lock off, read inside the same transaction.

#### Scenario: An owner who lost everything starts a reset

- **WHEN** a person passes the emailed code for an account with a passkey and chooses to reset from the second step
- **THEN** a reset waits, and the owner is emailed naming the cancel page's address as text

#### Scenario: A start without the emailed code

- **WHEN** a browser without a passed emailed code in its flow asks to start a reset
- **THEN** the system refuses it

#### Scenario: The lock is on at start

- **WHEN** a person asks to start a reset of an account whose tenant lock is on
- **THEN** the system refuses it and says that only the lock's own recovery code can help

#### Scenario: The keys side's records are not wired

- **WHEN** the setting is on but sign-in still uses the placeholder keys-side records
- **THEN** the system refuses every start and every finish

#### Scenario: An invitation's pending sign-in

- **WHEN** a pending sign-in opened by an invitation — which passed no emailed code — asks to start or finish a reset
- **THEN** the system refuses it, because only an emailed-code pending sign-in proves the mailbox — and its step shows no reset offers at all

#### Scenario: An account without a factor cannot start

- **WHEN** a person passes the emailed code for an account holding no passkey and no authenticator app and asks to start a reset
- **THEN** the system refuses it — there is nothing to reset

#### Scenario: The setting off gates the step's offers

- **WHEN** the setting is off and a reset is due or could start
- **THEN** the step shows a waiting reset's times but offers neither a start nor a finish — once the records are wired, cancelling works whether the setting is on or off

#### Scenario: The cancel surface before the records are wired

- **WHEN** the keys side's records are not wired and a person opens the cancel page or posts to a cancel or challenge route
- **THEN** every one answers 404 — no reset can exist before then, and the routes would only expose the enumeration oracles

#### Scenario: Wherever a start is allowed, the cancel routes answer

- **WHEN** the records are wired and a start is allowed
- **THEN** the cancel page and its routes answer — the start, finish and cancel surfaces all read the one records provider, so none can be wired while another is not

### Requirement: A reset waits seven days, then can be finished for seven days

A reset SHALL be due 168 hours after it starts and SHALL expire, unfinished, 168 hours after it is due. An expiry SHALL count as a cancellation and SHALL set no block. Until it finishes, the account's factors, codes, sessions and assistant apps SHALL keep working.

#### Scenario: During the wait

- **WHEN** a reset waits and the owner's assistant calls a tool
- **THEN** the call works as before, and its reply carries the reset notice

#### Scenario: Nobody finishes it

- **WHEN** a due reset is not finished within 168 hours
- **THEN** it expires, and the owner is told

#### Scenario: A finish after the window closed

- **WHEN** a person asks to finish a reset whose 168-hour finish window has closed
- **THEN** the finish is refused, and the sweep expires the reset at its next pass — the refusal changes nothing itself

### Requirement: An account holds one waiting reset, with a sticky block after an owner's cancel

The system SHALL hold at most one waiting reset per account. An owner-proved cancel — a factor or a code — SHALL block new starts until the account email changes, an owner lifts it on Home after a fresh factor check, or 180 days pass after the cancel that set it. A session whose last check is stale lifts nothing. After an expiry a new start SHALL be allowed. Starts SHALL draw the per-account email limits.

#### Scenario: A second start while one waits

- **WHEN** a person starts a reset on an account where one already waits
- **THEN** the system refuses it and leaves the waiting reset unchanged

#### Scenario: A restart after the owner cancelled

- **WHEN** a person starts a reset any time after the owner cancelled the last one with a passkey, while the block stands
- **THEN** the system refuses it

#### Scenario: An owner lifts the block on Home

- **WHEN** the owner, from a session with a fresh factor check, allows a reset again on Home
- **THEN** the block lifts and a new reset can start

#### Scenario: An email change lifts the block

- **WHEN** the account's email change is confirmed while a block stands
- **THEN** the block lifts, because the thief who held the old address can no longer read the request mailbox

#### Scenario: The block lifts after 180 days

- **WHEN** 180 days have passed since the owner-proved cancel that set the block, and a person starts a reset
- **THEN** the start is allowed — the block capped a repeat thief at about two attempts a year

#### Scenario: A factor check on Home names its proof

- **WHEN** the owner passes a factor check on Home while a reset waits
- **THEN** the reason is `factor_check`, owner-proved — and the block stands until it is lifted

#### Scenario: A lock cancel sets no block

- **WHEN** a waiting reset is cancelled with the reason `lock` because the tenant lock came on
- **THEN** no block is set — the cancel proved no owner — and a new start is refused only by the lock

#### Scenario: After an expiry a new start is allowed

- **WHEN** a reset expired unfinished and a person passes the emailed code and asks to start again
- **THEN** the new start is allowed — no block applies after an expiry

### Requirement: Anything the owner holds cancels a waiting reset

The system SHALL cancel a waiting reset when, after it started, an owner session is created by a passkey or the authenticator app, a session records a factor check, or a recovery session proves a code key — including an `auth_methods` update that adds `code_key` to a live recovery session. The database SHALL enforce these cancels in the transaction that makes the proof. An emailed code alone SHALL NOT cancel a reset. A session rotation SHALL NOT count as a new proof.

#### Scenario: The real owner signs in with a passkey

- **WHEN** a reset waits and the owner signs in with a passkey
- **THEN** the reset is cancelled with the reason `factor_sign_in`

#### Scenario: A factor check under an existing session

- **WHEN** a reset waits and the owner passes an authenticator-app check on Home
- **THEN** the reset is cancelled with the reason `factor_check`

#### Scenario: The owner recovers with a code

- **WHEN** a reset waits and the owner recovers with the recovery code
- **THEN** the reset is cancelled with the reason `recovery`

#### Scenario: The emailed code alone

- **WHEN** a reset waits and a person signs in with only the emailed code
- **THEN** the sign-in proves no factor, and the reset keeps waiting

#### Scenario: The owner cancels on Home

- **WHEN** a reset waits and the owner passes the factor check Home offers
- **THEN** the reset is cancelled with the reason `factor_check`, owner-proved, so new starts are blocked until the block lifts

#### Scenario: A recovery session gains the code proof

- **WHEN** a reset waits and a live recovery session's `auth_methods` update adds `code_key`
- **THEN** the reset is cancelled with the reason `recovery`, owner-proved

#### Scenario: A session rotates

- **WHEN** a session authenticated by a passkey before the reset started is rotated during the wait
- **THEN** the reset keeps waiting

#### Scenario: A sign-in committed mid-start still cancels

- **WHEN** a fresh passkey sign-in's transaction opened before a concurrent start committed, and the sign-in commits after it
- **THEN** the reset is cancelled — a fresh sign-in's own `now()` counts as after the start, while a rotation's older `authenticated_at` does not

### Requirement: Every end of a reset is announced

When a reset is cancelled, expires or finishes, the system SHALL email the owner and record a content-free event within the lifecycle sweep's interval. A notice of an owner-proved cancel or an expiry SHALL say that if the owner did not ask for the reset, someone who can read the account's email did, and that the owner should change the account email.

#### Scenario: A trigger's cancel is announced

- **WHEN** a passkey sign-in cancels a waiting reset
- **THEN** within the sweep interval the owner is emailed once and one event is recorded

### Requirement: A mailbox holder spends only their own tries, never the account's

The cancel page SHALL cancel on a cancel-only proof — two consecutive app codes in one request, or a code-key signature — granting nothing; a wrong proof, an unknown address and no reset SHALL get the same answer in the same time. A generous per-network lane SHALL bound all three cancel-page routes whatever address is typed, refusing even a right signature once spent; the app pair and challenge each bound per network plus the typed address; none touches the account's budgets or the app lock.

#### Scenario: A mailbox holder spends tries on the cancel page

- **WHEN** someone spends every app-code try for an address from one network with wrong codes
- **THEN** the owner, from another network, can still cancel — while a mailbox holder on the owner's own network who knows the account email can spend both of that network's cancel-page lanes for the owner's address, so the owner then cancels from another network or by a passkey sign-in on Home

#### Scenario: The account's budget is spent

- **WHEN** the account's daily code-miss budget is spent and the owner, on a new browser, types the recovery code on the cancel page
- **THEN** the reset is cancelled with the reason `code_key`

#### Scenario: A correct proof after many misses

- **WHEN** wrong code-key signatures have run many times against an address and a correct signature arrives from a network whose lane is not spent
- **THEN** the reset is cancelled — the proof draws no per-address lane, so misses never bound it

#### Scenario: A spent network lane refuses a right signature

- **WHEN** a cancel-page route's per-network lane is spent and a correct signature arrives from that network
- **THEN** the route refuses it, and the owner cancels from another network or by a passkey sign-in on Home

#### Scenario: Answers never leak the account

- **WHEN** a person types an unknown address, the same address in a different case, a real address whose account has no waiting reset, or a wrong code
- **THEN** all four get the same 401 FACTOR_REFUSED body after the same padded floor, and every address gets a code-key challenge of the same shape: the same fixed set of key versions, never the account's own keys or versions

#### Scenario: The owner cancels without the mailbox

- **WHEN** the owner lost the mailbox, holds the authenticator app, and types the account email and two consecutive correct app codes on the cancel page
- **THEN** the reset is cancelled with the reason `app_code`, owner-proved

#### Scenario: A contact code cancels on the cancel page

- **WHEN** the owner types the account email and a signature of the account's contact code over the page's challenge
- **THEN** the reset is cancelled with the reason `code_key`, owner-proved — a contact code is a code key

#### Scenario: A mailbox holder cannot lock the app through the cancel page

- **WHEN** someone spends wrong app codes on the cancel page across many network addresses
- **THEN** the app's miss counter and the account's budgets never move, and the worst they can do is cancel the reset — which is owner-proved and sets the block

#### Scenario: A cross-site POST is refused

- **WHEN** a request whose origin is not the service's own calls a cancel route
- **THEN** the route refuses it before any work, as every route that verifies a code or a signature does

#### Scenario: An active code key above the version window

- **WHEN** the owner's active code key numbers above the fixed window of versions 1–128 — the largest list whose signatures fit the cancel request's body cap
- **THEN** the code-key proof cannot name it, and the owner cancels with the app, a passkey sign-in or Home — and one holding only such a key who also lost the mailbox has no cancel path

### Requirement: A locked app's correct code still cancels a waiting reset

While a reset waits, two consecutive correct codes from a locked authenticator app SHALL cancel it on the cancel page and SHALL grant nothing else: no session and no sign-in. The second step and the recovery view SHALL show a link to the cancel page while a reset waits and SHALL NOT offer an app-code cancel themselves.

#### Scenario: A mailbox holder locks the app during the wait

- **WHEN** a reset waits and someone at the second step misses the app's code until the app locks
- **THEN** the app stays locked for sign-in, and the owner's two consecutive correct app codes on the cancel page still cancel the reset

#### Scenario: The owner has no link and a locked app

- **WHEN** a reset waits, the app was locked by someone else's misses, and the owner types the account email and the app's two consecutive correct codes on the cancel page
- **THEN** the reset is cancelled, and the browser receives no session

#### Scenario: The second step while a reset waits

- **WHEN** a reset waits and the account's app is locked
- **THEN** the second step shows a link to the cancel page and does not offer an app-code cancel

### Requirement: The cancel page changes nothing until the owner acts

The start, reminder and due emails SHALL carry no link to the cancel page and SHALL show its address as text for the owner to type; opening the page SHALL change nothing. A POST with a proof SHALL cancel the reset as the proof cancels do. The cancelled email SHALL NOT name the page.

#### Scenario: A mail scanner looks for a link

- **WHEN** a mail scanner fetches a waiting reset's email on delivery
- **THEN** the email carries no link to the cancel page — its address is text — and the reset keeps waiting

#### Scenario: The reminder names the same page

- **WHEN** the reminder email arrives a day before the reset is due
- **THEN** it names the same cancel page address as the start email, as text

#### Scenario: The cancelled email names no page

- **WHEN** the cancelled notice arrives
- **THEN** it names no cancel page

### Requirement: Finishing a reset leaves an account without a factor

While a reset is due and unexpired, the system SHALL let a person who passed a fresh emailed code finish it, in one transaction under the tenant row lock that re-reads the reset. Finishing SHALL remove every factor and code key, end every earlier session and pending sign-in or email change, revoke every assistant grant but no service credential, and give the finishing browser an owner session with the emailed-code method.

#### Scenario: A due reset is finished

- **WHEN** a person passes the emailed code seven days after a reset started and chooses to finish it
- **THEN** the account has no passkey, no authenticator app and no code key, every earlier owner and recovery session has ended, and every assistant app is disconnected
- **AND** the browser holds an owner session that can add a passkey without another emailed code
- **AND** Home and the finish email list the disconnected apps as after a recovery

#### Scenario: Finishing too early

- **WHEN** a person asks to finish a reset before it is due while the tenant lock is off
- **THEN** the system refuses it and changes nothing

#### Scenario: Finishing too early with the lock on

- **WHEN** a person asks to finish a reset before it is due and the tenant lock is on
- **THEN** the reset is cancelled with the reason `lock` — committed — and finishing is refused

#### Scenario: A finish races the owner's sign-in

- **WHEN** the owner signs in with a passkey while a person finishes the due reset
- **THEN** exactly one commits: either the reset is cancelled and the finish refuses, or the reset finishes and the passkey no longer signs in

#### Scenario: The lock was turned on during the wait

- **WHEN** a reset is due and the account's tenant lock is now on
- **THEN** the reset is cancelled with the reason `lock` — committed — and finishing is refused

#### Scenario: The keys side's records are not wired at finish

- **WHEN** a reset is due and the keys side's records are not wired
- **THEN** finishing is refused with the unwired refusal, not the lock's, and the reset keeps waiting

#### Scenario: A service credential after a reset

- **WHEN** an account that holds an operator-issued service credential is reset
- **THEN** the credential is not revoked

### Requirement: Ended resets are pruned after their notices

The lifecycle sweep SHALL delete a `cancelled` or `expired` reset row whose notices were sent and whose `ended_at` is older than thirty days, in bounded batches per run — except an owner-proved cancelled row, which SHALL stay while the account's block stands, because Home's blocked card reads it. A `finished` row SHALL stay: rare, and it is the record of a takeover.

#### Scenario: An old ended reset is pruned

- **WHEN** a cancelled reset's notice was sent and it ended more than thirty days ago
- **THEN** the sweep deletes the row

#### Scenario: A recently ended reset stays

- **WHEN** a reset ended a week ago
- **THEN** the sweep leaves the row

#### Scenario: A finished reset is never pruned

- **WHEN** a finished reset's notice was sent and it ended more than thirty days ago
- **THEN** the sweep leaves the row

### Requirement: The reset ships switched off

`EXOMEM_SIGN_IN_RESET` SHALL default to off. While it is off, the system SHALL refuse every start and finish and SHALL still cancel a waiting reset.

#### Scenario: The setting is off

- **WHEN** the setting is off and a person asks to start or finish a reset
- **THEN** the system refuses it

#### Scenario: Turned off during a wait

- **WHEN** the setting is turned off while a reset waits, and the owner cancels it on the cancel page
- **THEN** the reset is cancelled

## MODIFIED Requirements

### Requirement: An account with a factor needs it after the emailed code

When an account holds a passkey or an authenticator app, a correct emailed code SHALL NOT create an owner session, except when it finishes a due reset under "Finishing a reset leaves an account without a factor". It SHALL open the second step in the same browser: bound to an HTTP-only cookie, carrying the app's form nonce, lasting 10 minutes, with five tries. A passkey of the account, with or without user verification, or the authenticator app's code SHALL complete it. Every other path that would create an owner session for such an account SHALL take it. The device cookie SHALL NOT skip it.

#### Scenario: An owner with a passkey signs in from an app's window with the emailed code

- **WHEN** an owner with a passkey types the correct emailed code in an app's window, then uses the passkey in the second step
- **THEN** that window receives an owner session and continues to the waiting app's consent step

#### Scenario: An owner with only an authenticator app

- **WHEN** an owner with an authenticator app and no passkey types the correct emailed code, then the app's current code
- **THEN** the browser receives an owner session

#### Scenario: A security key without user verification at the second step

- **WHEN** an owner types the correct emailed code, then touches a saved security key that does not verify the user
- **THEN** the browser receives an owner session

#### Scenario: A stolen mailbox

- **WHEN** someone who can read the owner's email but holds no passkey, no authenticator app and no code types the correct emailed code
- **THEN** no session is created, and the second step offers only the factors and its fallbacks, and a reset when the reset is on

#### Scenario: A passkey ceremony fails

- **WHEN** the passkey ceremony at the second step ends with `NotAllowedError`
- **THEN** the step offers a passkey on another device first, then another browser, then the authenticator app when the account has one
- **AND** it offers recovery last, marked as removing every passkey, the authenticator app and every app connection

#### Scenario: The window cannot use passkeys

- **WHEN** an owner with a passkey reaches the second step in a window that cannot use passkeys
- **THEN** the step says so and names another browser, and offers no passkey on another device

#### Scenario: The second step from another browser

- **WHEN** a passkey response or an authenticator-app code arrives for the second step without its cookie
- **THEN** the system refuses it

#### Scenario: The second step expires

- **WHEN** 10 minutes pass after the correct emailed code
- **THEN** the second step refuses every try and the page offers a new email

#### Scenario: A known browser

- **WHEN** a browser with a valid device cookie for an account with a factor types the correct emailed code
- **THEN** the browser receives the second step, not a session

#### Scenario: An account without a factor

- **WHEN** an owner with no passkey, no authenticator app and no pending enrolment types the correct emailed code
- **THEN** the browser receives an owner session, as before this change

### Requirement: Every factor change is announced to the owner

Each added, removed or locked factor, recovery, code-key change, counter refusal, and each start, reminder, due time, cancel, expiry and finish of a reset SHALL email the account address. A factor change, recovery, code-key change and counter refusal SHALL queue its email in the transaction of the change; a reset's emails SHALL be queued within the lifecycle sweep's interval. The email SHALL name the change, its time and the factor's name where one applies, say what to do if the owner did not make it and link Home — except the reset's start, reminder and due emails, which name the cancel page's address as text and carry no link. Each change SHALL record a content-free event.

#### Scenario: An owner adds a passkey

- **WHEN** an owner adds a passkey named "Work laptop"
- **THEN** one email names "Work laptop", the time, and what to do if the owner did not add it

#### Scenario: A reset finishes

- **WHEN** a reset finishes
- **THEN** one finish email says that every passkey, the app and every code were removed and lists the disconnected apps — not an email per factor removed

#### Scenario: Events carry no secret

- **WHEN** the system records a factor, recovery, reset, email-check or proof event
- **THEN** the event holds no code, no secret, no public key, no credential ID and no email address

### Requirement: Authenticator-app tries are bounded

The system SHALL count each authenticator-app try before comparing it. At the second step a miss SHALL take the code-miss budgets and one of the step's tries. Under an owner session a miss SHALL take only that session's budget of 10. After 100 consecutive misses the system SHALL lock the app, keep counting it as a factor and email the owner. An accepted code SHALL reset the count. The operator's unlock SHALL NOT unlock the app or skip the second step. On the sign-in-reset cancel page a try SHALL count under the per-network lane and the per-network-plus-typed-address bound only: it SHALL NOT draw the code-miss budgets, a miss SHALL NOT move the app's miss counter, and a correct pair SHALL reset it — and SHALL still use up its time steps under the replay rule.

#### Scenario: A stranger cannot lock out a known browser at the second step

- **WHEN** strangers have spent the account's daily budget and the network address's hourly budget
- **THEN** a correct authenticator-app code from a browser with a valid device cookie for the account is accepted

#### Scenario: Checks inside a session spare the account's budget

- **WHEN** strangers have spent the account's daily budget and the owner, signed in, confirms a factor change on Home with the authenticator app
- **THEN** the check is accepted, and its misses take nothing from the account's budget

#### Scenario: A session spends its own budget

- **WHEN** a session has missed 10 authenticator-app checks
- **THEN** its further checks are refused until the owner signs in again

#### Scenario: The hundredth consecutive miss

- **WHEN** an authenticator app misses for the hundredth time in a row
- **THEN** the system locks it and emails the owner
- **AND** a correct emailed code still opens the second step, where a passkey or recovery completes it and the emailed code alone never does

#### Scenario: The operator lifts the budgets

- **WHEN** the operator clears the budgets of an owner whose authenticator-app misses spent them
- **THEN** the owner's next correct code is accepted
- **AND** no session is created without the second step, and a locked app stays locked

#### Scenario: Cancel-page tries stay off the app counter

- **WHEN** someone misses the app's code on the sign-in-reset cancel page until the per-address bound refuses
- **THEN** a miss does not move the app's consecutive-miss count, the account's budgets or the app lock
- **AND** a correct pair there still cancels a waiting reset and resets the app's miss counter

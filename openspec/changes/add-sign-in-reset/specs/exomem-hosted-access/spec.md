## ADDED Requirements

### Requirement: A reset starts only after the emailed code, without the tenant lock

The system SHALL let a person start a reset only after a correct emailed code in the same flow, on the second step or the recovery view, for an account with a factor or pending enrolment. It SHALL refuse unless the keys side's records are wired and report the tenant lock off, reading them inside the same transaction.

#### Scenario: An owner who lost everything starts a reset

- **WHEN** a person passes the emailed code for an account with a passkey and chooses to reset from the second step
- **THEN** a reset waits, and the owner is emailed with a link to the cancel page

#### Scenario: A start without the emailed code

- **WHEN** a browser without a passed emailed code in its flow asks to start a reset
- **THEN** the system refuses it

#### Scenario: The lock is on at start

- **WHEN** a person asks to start a reset of an account whose tenant lock is on
- **THEN** the system refuses it and says that only the lock's own recovery code can help

#### Scenario: The keys side's records are not wired

- **WHEN** the setting is on but sign-in still uses the placeholder keys-side records
- **THEN** the system refuses every start and every finish

### Requirement: A reset waits seven days, then can be finished for seven days

A reset SHALL be due 168 hours after it starts and SHALL expire, unfinished, 168 hours after it is due. An expiry SHALL count as a cancellation. Until it finishes, the account's factors, codes, sessions and assistant apps SHALL keep working.

#### Scenario: During the wait

- **WHEN** a reset waits and the owner's assistant calls a tool
- **THEN** the call works as before, and its reply carries the reset notice

#### Scenario: Nobody finishes it

- **WHEN** a due reset is not finished within 168 hours
- **THEN** it expires, and the owner is told

### Requirement: An account holds one waiting reset, with a cool-down after an owner's cancel

The system SHALL hold at most one waiting reset per account. After a cancel that proved a factor or a code, it SHALL refuse a new start for 30 days. After a cancel that proved only the mailbox, or an expiry, it SHALL allow a new start. Each start SHALL draw the per-account email limits.

#### Scenario: A second start while one waits

- **WHEN** a person starts a reset on an account where one already waits
- **THEN** the system refuses it and leaves the waiting reset unchanged

#### Scenario: A restart after the owner cancelled

- **WHEN** a person starts a reset 20 days after the owner cancelled the last one with a passkey
- **THEN** the system refuses it

#### Scenario: A restart after a mailbox-only cancel

- **WHEN** a person starts a reset the day after the last one was cancelled from the cancel page without a proof
- **THEN** a new reset waits

### Requirement: Anything the owner holds cancels a waiting reset

The system SHALL cancel a waiting reset when, after it started, an owner session is created by a passkey or the authenticator app, a session records a factor check, or a recovery session proves a code key. The database SHALL enforce these cancels in the transaction that makes the proof. An emailed code alone SHALL NOT cancel a reset. A session rotation SHALL NOT count as a new proof.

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

- **WHEN** a reset waits on an account pending enrolment and a person signs in with only the emailed code
- **THEN** the recovery session holds no code key, and the reset keeps waiting

#### Scenario: A session rotates

- **WHEN** a session authenticated by a passkey before the reset started is rotated during the wait
- **THEN** the reset keeps waiting

### Requirement: Every end of a reset is announced

When a reset is cancelled, expires or finishes, the system SHALL email the owner and record a content-free event within the lifecycle sweep's interval. A notice of a cancel that proved a factor or a code SHALL say that someone who can read the account's email asked for the reset and that the owner should change the account email.

#### Scenario: A trigger cancels a reset

- **WHEN** a passkey sign-in cancels a waiting reset
- **THEN** within the sweep interval the owner is emailed once and one event is recorded

### Requirement: A mailbox holder cannot take the owner's means to cancel

The cancel page SHALL accept a passkey, an authenticator-app code or a code-key signature, and SHALL cancel without creating a session. It SHALL NOT draw the account's code-miss budget or any budget shared by everyone who holds the link; it SHALL bound code-key signatures and app codes per network address. App codes there SHALL follow the app's replay rule and count toward its lock counter.

#### Scenario: A mailbox holder spends tries on the cancel page

- **WHEN** someone with the link spends every try from one network address with wrong codes
- **THEN** the owner, from another address, can still cancel with the recovery code

#### Scenario: The account's budget is spent

- **WHEN** the account's daily code-miss budget is spent and the owner, on a new browser, types the recovery code on the cancel page
- **THEN** the reset is cancelled with the reason `recovery`

### Requirement: A locked app's correct code still cancels a waiting reset

While a reset waits, a correct code from a locked authenticator app SHALL cancel it on the cancel page, the second step or the recovery view, and SHALL grant nothing else: no session and no sign-in.

#### Scenario: A mailbox holder locks the app during the wait

- **WHEN** a reset waits and someone at the second step misses the app's code until the app locks
- **THEN** the app stays locked for sign-in, and the owner's correct app code on the cancel page still cancels the reset

#### Scenario: The owner has no link and a locked app

- **WHEN** a reset waits, the app was locked by someone else's misses, and the owner types the app's correct code at the second step
- **THEN** the reset is cancelled, and the browser receives no session

### Requirement: The cancel page changes nothing until the owner acts

The start email SHALL link to a cancel page with a one-use token, stored only as its HMAC and valid until the reset ends. Opening the page SHALL change nothing. A POST with a proof SHALL cancel the reset as decision 3's cancels do; a POST without a proof SHALL cancel it with the reason `email_link` and start no cool-down.

#### Scenario: A mail scanner opens the link

- **WHEN** a mail scanner fetches the cancel link on delivery
- **THEN** the reset keeps waiting

#### Scenario: The owner cancels without a proof

- **WHEN** a person on the cancel page chooses "Cancel the reset"
- **THEN** the reset is cancelled with the reason `email_link`, and a second use of the token changes nothing

#### Scenario: The link after the reset finished

- **WHEN** a person opens the cancel link of a finished reset
- **THEN** the page says the reset already finished and offers sign-in

### Requirement: Finishing a reset leaves an account without a factor

While a reset is due and unexpired, the system SHALL let a person who passed a fresh emailed code finish it, in one transaction under the tenant row lock that re-reads the reset. Finishing SHALL remove every factor and code key, end every earlier session and pending sign-in or email change, revoke every assistant grant but no service credential, and give the finishing browser an owner session with the emailed-code method.

#### Scenario: A due reset is finished

- **WHEN** a person passes the emailed code seven days after a reset started and chooses to finish it
- **THEN** the account has no passkey, no authenticator app and no code key, every earlier owner and recovery session has ended, and every assistant app is disconnected
- **AND** the browser holds an owner session that can add a passkey without another emailed code
- **AND** Home and the finish email list the disconnected apps as after a recovery

#### Scenario: Finishing too early

- **WHEN** a person asks to finish a reset before it is due
- **THEN** the system refuses it and changes nothing

#### Scenario: A finish races the owner's sign-in

- **WHEN** the owner signs in with a passkey while a person finishes the due reset
- **THEN** exactly one commits: either the reset is cancelled and the finish refuses, or the reset finishes and the passkey no longer signs in

#### Scenario: The lock was turned on during the wait

- **WHEN** a reset is due and the account's tenant lock is now on
- **THEN** finishing is refused, and the reset is cancelled with the reason `lock`

#### Scenario: A service credential after a reset

- **WHEN** an account that holds an operator-issued service credential is reset
- **THEN** the credential is not revoked

### Requirement: The reset ships switched off

`EXOMEM_SIGN_IN_RESET` SHALL default to off. While it is off, the system SHALL refuse every start and finish, and SHALL still cancel a waiting reset.

#### Scenario: The setting is off

- **WHEN** the setting is off and a person asks to start or finish a reset
- **THEN** the system refuses it

#### Scenario: Turned off during a wait

- **WHEN** the setting is turned off while a reset waits, and the owner cancels it on the cancel page
- **THEN** the reset is cancelled

## MODIFIED Requirements

### Requirement: An account with a factor needs it after the emailed code

When an account holds a passkey or an authenticator app, a correct emailed code SHALL NOT create an owner session, except when it finishes a due reset (`add-sign-in-reset`). It SHALL open the second step in the same browser: bound to an HTTP-only cookie, carrying the app's form nonce, lasting 10 minutes, with five tries. A passkey of the account, with or without user verification, or the authenticator app's code SHALL complete it. Every other path that would create an owner session for such an account SHALL take it. The device cookie SHALL NOT skip it.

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

- **WHEN** the passkey ceremony at the second step ends with `NotAllowedError` or cannot run
- **THEN** the step offers a passkey on another device first, then another browser, then the authenticator app when the account has one
- **AND** it offers recovery last, marked as removing every passkey, the authenticator app and every app connection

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

Each added, removed or locked factor, recovery, code-key change, counter refusal, and each start, reminder, due time, cancel, expiry and finish of a reset SHALL email the account address. A factor change, recovery, code-key change and counter refusal SHALL queue its email in the transaction of the change; a reset's emails SHALL be queued within the lifecycle sweep's interval. The email SHALL name the change, its time and the factor's name where one applies, say what to do if the owner did not make it and link Home. Each change SHALL record a content-free event.

#### Scenario: An owner adds a passkey

- **WHEN** an owner adds a passkey named "Work laptop"
- **THEN** one email names "Work laptop", the time, and what to do if the owner did not add it

#### Scenario: A reset finishes

- **WHEN** a reset finishes
- **THEN** one email says that every passkey, the app and every code were removed and lists the disconnected apps

#### Scenario: Events carry no secret

- **WHEN** the system records a factor, recovery, reset, email-check or proof event
- **THEN** the event holds no code, no secret, no public key, no credential ID and no email address

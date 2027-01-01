## ADDED Requirements

### Requirement: An account records its browsers by a random token

The system SHALL give each browser that signs an owner in a random token in an HttpOnly, Secure, SameSite=Lax cookie. The database SHALL keep only a digest that binds the token to the account. The cookie SHALL outlive sign-out. The token MUST NOT sign anybody in or weaken a check or a limit. The system MUST NOT store a browser name, User-Agent or network address with the digest.

#### Scenario: Sign-in after a sign-out

- **WHEN** an owner signs out and signs in again in the same browser
- **THEN** the browser is recorded already and no new-browser email is sent

#### Scenario: One browser, two accounts

- **WHEN** two accounts sign in from the same browser
- **THEN** each account records the browser under a different digest

#### Scenario: The token without a sign-in

- **WHEN** a request carries a recorded browser's token and no session
- **THEN** it gets no access, and the sign-in asks for everything it asks for otherwise

### Requirement: A browser is recorded in silence only when its sign-in is explained

The system SHALL record a browser without an email when its sign-in opens a new account, or a deleted one again. It SHALL do the same for a browser that holds a valid sign-in device cookie of this account from before the release. That cookie MUST be at least as new as the account's last recovery or reset, and the account MUST NOT have forgotten its browsers since the release. No other first sign-in of a browser SHALL be silent.

#### Scenario: New account

- **WHEN** a person opens a new account
- **THEN** their browser is recorded and no new-browser email is sent

#### Scenario: An invitation to an account that was never paid for

- **WHEN** an invitation admits an existing account before its first payment again, in a browser that is not recorded
- **THEN** the system sends the new-browser email, with the time in the zone that the account had before

#### Scenario: A browser that signed in before the release

- **WHEN** a browser signs in with a device cookie that this account got before the release
- **THEN** the browser is recorded and no new-browser email is sent

#### Scenario: The first sign-in to an existing account after the release

- **WHEN** a browser without that cookie signs in to an account that existed before the release and has no recorded browser
- **THEN** the system sends the new-browser email

#### Scenario: A device cookie that proves nothing

- **WHEN** the device cookie was issued after the release, belongs to another account, or is older than the account's last "Sign out everywhere", recovery or reset
- **THEN** the system sends the new-browser email

### Requirement: A sign-in from a new browser emails the owner

When an owner session starts in a browser that is not recorded, the system SHALL record the browser and SHALL queue an email to the account's address of that moment. This SHALL cover the emailed code, the second step, a passkey, and the end of a recovery or a reset. A sign-in in an app's own window SHALL count like any other. Reviewer sign-in, operator requests and the connection of an app SHALL queue none.

#### Scenario: A stranger signs in with an emailed code

- **WHEN** a browser that is not recorded signs in with a correct emailed code
- **THEN** the owner gets one email within minutes

#### Scenario: The address changes afterwards

- **WHEN** the account's address changes after the sign-in and before the email is sent
- **THEN** the email goes to the former address

#### Scenario: The second step is not passed

- **WHEN** a correct emailed code opens the second step and nobody completes it
- **THEN** no owner session starts and no new-browser email is sent

#### Scenario: An app is connected

- **WHEN** a signed-in owner approves an app
- **THEN** no new-browser email is sent

### Requirement: The new-browser email says what happened and what to do

The email SHALL name the kind of browser and the time with its offset from UTC. It SHALL tell these steps in this order: change the password of the mailbox, sign in and sign out everywhere, then sign in again, disconnect every app and connect one's own again. It SHALL offer a reply for help. The email MUST NOT contain a network address, a place, anything from the memory, a sign-in code or a link that signs in.

#### Scenario: A browser with a known name

- **WHEN** the User-Agent is one of Chrome on Windows
- **THEN** the email says "Chrome on Windows"

#### Scenario: A User-Agent that holds other text

- **WHEN** the User-Agent holds a sentence and a web address instead of a browser
- **THEN** the email says "A browser we could not name" and shows none of that text

#### Scenario: A User-Agent of a crawler or an AI agent

- **WHEN** the User-Agent names a program that reads pages by itself
- **THEN** the email says "A browser we could not name", so the owner does not take it for an app that they connected

#### Scenario: An account with a passkey

- **WHEN** the email goes to an account with a passkey or an authenticator app
- **THEN** the second step says to remove every passkey and authenticator app that the owner does not know and to replace the recovery code, before signing out everywhere

#### Scenario: The sign-in changes the account's time zone

- **WHEN** the new browser reports another time zone than the account had
- **THEN** the email shows the time in the zone that the account had before

### Requirement: The new-browser email never blocks a sign-in

The email's row SHALL be stored in the transaction that creates the session. The sign-in MUST NOT wait for the mail provider. When the browser check or the row fails, the sign-in SHALL still succeed, and the browser SHALL stay a new one. The event in the log SHALL hold the kind of error and nothing else of it.

#### Scenario: The mail provider is down

- **WHEN** a new browser signs in while the mail provider does not answer
- **THEN** the sign-in succeeds, and the delivery job sends the email later

#### Scenario: The browser check fails

- **WHEN** an error occurs while the system checks or records the browser
- **THEN** the sign-in succeeds, and the logged event holds the SQLSTATE or the name of the error
- **AND** the next sign-in of that browser sends the email

### Requirement: The limit on new-browser emails hides no browser

For each account and address, the system SHALL send at most three new-browser emails in any 24 hours. The next new browser after that SHALL queue one further email for the time when the limit allows it. That email SHALL name the sign-in that queued it, SHALL say that more browsers may have signed in since, and SHALL tell the same steps. An email that failed, expired or was cancelled MUST NOT count towards the limit. Forgetting a browser MUST NOT reset the limit.

#### Scenario: The first strange sign-in

- **WHEN** a stranger signs in from a new browser and the account is under the limit
- **THEN** the email is queued for sending at once

#### Scenario: Six new browsers in a day

- **WHEN** six new browsers sign in to an account within 24 hours
- **THEN** three emails are sent at once
- **AND** one further email is sent when the first is 24 hours old
- **AND** it names the fourth browser and says that more browsers may have signed in since
- **AND** it says that there is nothing to do only if all of them were the owner

#### Scenario: An email that failed

- **WHEN** one of three emails failed and a new browser signs in within the same 24 hours
- **THEN** its email is queued for sending at once

#### Scenario: The limit after a sign-out everywhere

- **WHEN** an account got three of these emails within 24 hours and its owner signs out everywhere
- **THEN** a new browser in the same 24 hours is told of in the further email

#### Scenario: A further email waits at a sign-out everywhere

- **WHEN** a further email waits and the owner signs out everywhere
- **THEN** that email is still sent at its time

#### Scenario: The address changes in the pause

- **WHEN** three emails were sent, a further one waits, and the owner changes the account's address
- **THEN** the next new browser sends an email to the new address at once
- **AND** the further email still goes to the former address

### Requirement: Owners can sign out everywhere

Settings in Home SHALL offer owners one action that ends every owner session of the account, the asking browser's included. In the same transaction it SHALL end every app approval that no app has used, every unused sign-in code, every second step in progress and a pending change of the email address. It SHALL ask for a confirmation first. Connected apps SHALL stay connected. The screen SHALL say so, link to Apps, and say that a stranger's app can look like the owner's own.

#### Scenario: A stranger is signed in

- **WHEN** an owner signs out everywhere while a stranger's browser is signed in
- **THEN** the stranger's next request gets no access
- **AND** the owner's browser goes to the sign-in page

#### Scenario: A stranger holds an unused code

- **WHEN** a code was emailed before the owner signs out everywhere, and somebody enters it afterwards
- **THEN** the code is refused

#### Scenario: A sign-in at the same moment

- **WHEN** a sign-in with an emailed code runs while the owner signs out everywhere
- **THEN** the account has no live session from that code afterwards

#### Scenario: A stranger asked to change the address

- **WHEN** a change of the email address is pending and the owner signs out everywhere
- **THEN** its confirmation link changes nothing

#### Scenario: Connected apps

- **WHEN** an owner signs out everywhere
- **THEN** every connected app keeps its access until the owner disconnects it

#### Scenario: A stranger's own app under the owner's entry

- **WHEN** an owner disconnects an app that a stranger had connected too
- **THEN** every token of both is refused

#### Scenario: The request is not the owner's

- **WHEN** the request lacks the session's CSRF value, comes from another origin, or comes from a reviewer
- **THEN** it is refused and no session ends

#### Scenario: The action fails

- **WHEN** an error occurs while the action runs
- **THEN** nothing has ended, and Home says that it did not finish

#### Scenario: The asking session has ended already

- **WHEN** an owner asks for it in a browser whose session has ended
- **THEN** Home goes to the sign-in page

#### Scenario: Somebody changed the address

- **WHEN** the account's address is no longer the owner's and the owner presses "Sign out everywhere" in a browser that is still signed in
- **THEN** the question names that address, which the next code goes to, before anything ends

#### Scenario: A double click

- **WHEN** an owner double-clicks "Sign out everywhere"
- **THEN** Home asks the question and nothing ends

#### Scenario: Wrong codes from a stranger

- **WHEN** somebody uses up an account's wrong codes after the owner signed out everywhere
- **THEN** the owner's browser still has a budget of its own

### Requirement: Signing out everywhere forgets the other browsers

When an owner signs out everywhere, recovers the account with a code, or finishes a sign-in reset, the system SHALL forget every recorded browser of the account except the one that asks. A sign-in device cookie MUST NOT record a browser of that account in silence after that. "Sign out everywhere" SHALL also give the asking browser a new token in place of the recorded one.

#### Scenario: The stranger comes back

- **WHEN** a stranger's browser was recorded, the owner signs out everywhere, and that browser signs in again
- **THEN** the owner gets a new-browser email

#### Scenario: The owner comes back

- **WHEN** an owner signs out everywhere in a recorded browser and signs in again in it
- **THEN** no new-browser email is sent

#### Scenario: Somebody copied the token

- **WHEN** another browser holds a copy of the asking browser's token, the owner signs out everywhere, and that other browser signs in
- **THEN** the owner gets a new-browser email

#### Scenario: A stranger finishes a reset

- **WHEN** a reset is finished in a browser that is not recorded
- **THEN** the owner gets a new-browser email

### Requirement: Recorded browsers are not kept for ever

The system SHALL delete a recorded browser 400 days after its latest sign-in, and SHALL keep at most 50 per account. The end of an account deletion SHALL delete all of them.

#### Scenario: Account deletion

- **WHEN** an account's deletion finishes
- **THEN** the database holds no recorded browser of that account

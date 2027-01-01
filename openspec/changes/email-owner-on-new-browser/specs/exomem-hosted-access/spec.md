## ADDED Requirements

### Requirement: An account knows its browsers by a random token

The system SHALL give each browser that signs an owner in a random token in an HttpOnly, Secure, SameSite=Lax cookie. The database SHALL keep only a digest that binds the token to the account. The cookie SHALL outlive sign-out. The token MUST NOT sign anybody in or weaken a check or a limit. The system MUST NOT store a browser name, User-Agent or network address with the digest.

#### Scenario: Sign-in after a sign-out

- **WHEN** an owner signs out and signs in again in the same browser
- **THEN** the browser is known and no new-browser email is sent

#### Scenario: One browser, two accounts

- **WHEN** two accounts sign in from the same browser
- **THEN** each account knows the browser under a different digest

#### Scenario: The token without a sign-in

- **WHEN** a request carries a known browser's token and no session
- **THEN** it gets no access, and the sign-in asks for everything it asks for otherwise

### Requirement: The first known browser sends no email

An account's first known browser SHALL become known without an email. A browser whose session is older than the account's first known browser SHALL become known without an email at its next visit to Home. A visit to Home under any later session MUST NOT make a browser known.

#### Scenario: New account

- **WHEN** a person opens a new account
- **THEN** their browser is known and no new-browser email is sent

#### Scenario: Two browsers signed in at the release

- **WHEN** an owner is signed in on two browsers at the release and opens Home on each
- **THEN** both browsers are known and no new-browser email is sent

#### Scenario: A copied cookie of a later session

- **WHEN** a session started after the account's first browser became known, and its cookie is used in another browser
- **THEN** that browser does not become known

#### Scenario: Every browser was deleted after 400 days

- **WHEN** an account that once had a known browser has none left, and a browser signs in
- **THEN** the system sends the new-browser email

### Requirement: A sign-in from a new browser emails the owner

When an owner session starts in a browser that the account does not know, the system SHALL make the browser known and SHALL queue one email to the account's address of that moment. This SHALL cover the emailed code, the second step, a passkey, an invitation, and the end of a recovery or a reset. Reviewer sign-in, operator requests and the connection of an app SHALL queue none.

#### Scenario: A stranger signs in with an emailed code

- **WHEN** a browser that the account does not know signs in with a correct emailed code
- **THEN** the owner gets one email, sent without waiting for the delivery job

#### Scenario: The address changes afterwards

- **WHEN** the account's address changes after the sign-in and before the email is sent
- **THEN** the email goes to the former address

#### Scenario: The second step is not passed

- **WHEN** a correct emailed code opens the second step and nobody completes it
- **THEN** no owner session starts and no new-browser email is sent

#### Scenario: An app is connected from a known browser

- **WHEN** a signed-in owner approves an app in a known browser
- **THEN** no new-browser email is sent

### Requirement: The new-browser email says what happened and what to do

The email SHALL name the kind of browser and the time with its offset from UTC. It SHALL tell every account the same steps, in this order: change the password of the mailbox, sign in and sign out everywhere, then sign in again and disconnect unknown apps. It SHALL offer a reply for help. The email MUST NOT contain a network address, a place, anything from the memory, a sign-in code or a link that signs in.

#### Scenario: A browser with a known name

- **WHEN** the User-Agent is one of Chrome on Windows
- **THEN** the email says "Chrome on Windows"

#### Scenario: A User-Agent that holds other text

- **WHEN** the User-Agent holds a sentence and a web address instead of a browser
- **THEN** the email says "a browser we could not name" and shows none of that text

#### Scenario: An account with a passkey

- **WHEN** the email goes to an account with a passkey or an authenticator app
- **THEN** it holds the same steps as for every other account

#### Scenario: The sign-in changes the account's time zone

- **WHEN** the new browser reports another time zone than the account had
- **THEN** the email shows the time in the zone that the account had before

### Requirement: The new-browser email never blocks a sign-in

The email's row SHALL be stored in the transaction that creates the session. The answer to the sign-in MUST NOT wait for the mail provider. When the browser check or the row fails, the sign-in SHALL still succeed, and the browser SHALL stay unknown.

#### Scenario: The mail provider is down

- **WHEN** a new browser signs in while the mail provider does not answer
- **THEN** the sign-in succeeds, and the delivery job sends the email later

#### Scenario: The browser check fails

- **WHEN** an error occurs while the system checks or records the browser
- **THEN** the sign-in succeeds and an event without content is logged
- **AND** the browser counts as one that the account does not know at its next sign-in

### Requirement: New-browser emails are limited per account

The system SHALL send an account at most three new-browser emails in any 24 hours and ten in any 30 days. The email that reaches a limit SHALL say so and name when the next one can come. The next email after that SHALL state how many other new browsers signed in since the last one. Forgetting a browser MUST NOT reset a limit.

#### Scenario: The first strange sign-in

- **WHEN** a stranger signs in from a new browser and the account is under both limits
- **THEN** the email is sent at once

#### Scenario: A fourth new browser in a day

- **WHEN** four new browsers sign in to an account within 24 hours
- **THEN** three emails are sent, and the third names when the next one can come
- **AND** the next email after that time counts the fourth browser

#### Scenario: A limit after a sign-out everywhere

- **WHEN** an account got three of these emails within 24 hours and its owner signs out everywhere
- **THEN** a new browser in the same 24 hours sends no fourth email

### Requirement: Owners can sign out everywhere

Settings in Home SHALL offer owners one action that ends every owner session of the account, the asking browser's included. In the same transaction it SHALL end every app approval that no app has used, every unused sign-in code, every second step in progress and a pending change of the email address. It SHALL ask for a confirmation first. Connected apps SHALL stay connected, and the screen SHALL say so and link to Apps.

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

#### Scenario: The request is not the owner's

- **WHEN** the request lacks the session's CSRF value, comes from another origin, or comes from a reviewer
- **THEN** it is refused and no session ends

#### Scenario: The action fails

- **WHEN** an error occurs while the action runs
- **THEN** nothing has ended, and Home says that it did not finish

### Requirement: Signing out everywhere forgets the other browsers

When an owner signs out everywhere, recovers the account with a code, or finishes a sign-in reset, the system SHALL forget every known browser of the account except the one that asks. An account without a known browser MUST NOT get a silent first one after that.

#### Scenario: The stranger comes back

- **WHEN** a stranger's browser was known, the owner signs out everywhere, and that browser signs in again below the limits
- **THEN** the owner gets a new-browser email

#### Scenario: The owner comes back

- **WHEN** an owner signs out everywhere in a known browser and signs in again in it
- **THEN** no new-browser email is sent

#### Scenario: A stranger finishes a reset

- **WHEN** a reset is finished in a browser that the account does not know
- **THEN** the owner gets a new-browser email

### Requirement: Known browsers are not kept for ever

The system SHALL delete a known browser 400 days after its latest sign-in, and SHALL keep at most 50 per account. The end of an account deletion SHALL delete all of them.

#### Scenario: Account deletion

- **WHEN** an account's deletion finishes
- **THEN** the database holds no known browser of that account

## ADDED Requirements

### Requirement: An owner can add passkeys of every kind

An owner SHALL be able to add platform passkeys and FIDO2 security keys, up to ten active per account, each with a name. Registration SHALL ask for user verification as preferred, request attestation `none`, prefer a discoverable credential, exclude the account's credentials and request the PRF capability with no evaluation input. The system SHALL refuse a credential ID that any account holds, and SHALL store the user verification flag and PRF as yes, no or unknown.

#### Scenario: An owner adds a platform passkey

- **WHEN** an owner chooses "Add a passkey", confirms with Windows Hello, a Mac or iPhone fingerprint, or an Android screen lock, and names it
- **THEN** the passkey is saved with its name, its backup flags, its user verification and the time it was added

#### Scenario: An owner adds a security key

- **WHEN** an owner chooses "Add a security key" and touches a FIDO2 key after entering its PIN
- **THEN** the ceremony asks for a cross-platform authenticator with the `security-key` hint
- **AND** the key is saved like any other passkey

#### Scenario: A security key without user verification

- **WHEN** an owner adds a key that answers registration without user verification, such as a U2F-only key
- **THEN** the key is saved and Home labels it "Works after the emailed code"

#### Scenario: The eleventh passkey

- **WHEN** an account with ten active passkeys asks to add another
- **THEN** the system refuses and names the limit

#### Scenario: PRF capability without output

- **WHEN** the system builds options for registration
- **THEN** the options carry the PRF extension with no evaluation input
- **AND** options for every other ceremony carry no PRF extension, and the system never reads a PRF output

#### Scenario: A browser that reports nothing about PRF

- **WHEN** a registration response carries no PRF result
- **THEN** the passkey is saved with PRF unknown, not with PRF unsupported

### Requirement: Passkey ceremonies run on one relying party

Every passkey ceremony SHALL use the relying party ID that its own setting names, `evermatter.ai` in production, never one derived from a request, and SHALL verify each response's origin against the configured expected origins. The system SHALL offer passkey ceremonies only while the public base origin's host is the relying party ID or a subdomain of it. Elsewhere the second step SHALL say that passkeys are unavailable here for now.

#### Scenario: A response from an unexpected origin

- **WHEN** a passkey response names an origin that is not in the configured expected origins
- **THEN** the system refuses it, whatever host received the request

#### Scenario: The pages serve outside the relying party

- **WHEN** the public base origin's host is neither `evermatter.ai` nor a subdomain of it, and an owner with a passkey reaches the second step
- **THEN** the step says that passkeys are unavailable here for now and offers the authenticator app when the account has one
- **AND** recovery stays the last choice

### Requirement: A passkey signs in on its own

The system SHALL let a person sign in with a passkey and no email, through autofill on the sign-in page's email field or a "Sign in with a passkey" button. Such a sign-in SHALL require user verification. A passkey SHALL sign in only when its response verifies with the stored public key of an active passkey and a challenge issued for that purpose and never used. A passkey sign-in SHALL create an owner session and resume the browser's live OAuth continuation.

#### Scenario: Autofill in an app's window

- **WHEN** a person opens sign-in from an app's window and picks a saved passkey from the email field's autofill
- **THEN** that window receives an owner session and continues to the waiting app's consent step
- **AND** no email is sent

#### Scenario: A security key from the button

- **WHEN** a person chooses "Sign in with a passkey" and touches a security key that holds a passkey for the account, entering its PIN
- **THEN** the browser receives an owner session

#### Scenario: A key without user verification alone

- **WHEN** a passkey response without user verification arrives for a sign-in without the emailed code
- **THEN** the system refuses it

#### Scenario: An unknown or revoked credential

- **WHEN** a passkey response names a credential that no account holds, or a revoked passkey
- **THEN** the system refuses it with an answer distinct from a failed check, and the page tells the browser's passkey provider that the credential is unknown

#### Scenario: A counter that goes backwards

- **WHEN** a passkey reports a counter that is not greater than the stored one, and either is not zero
- **THEN** the system refuses the sign-in, records the event and emails the owner once for that passkey

#### Scenario: A synced passkey reports zero

- **WHEN** a passkey reports a counter of zero and the stored counter is zero
- **THEN** the counter does not refuse the sign-in

### Requirement: Ceremony challenges are self-contained and used once

Each ceremony challenge SHALL carry its purpose, an expiry, a nonce and an HMAC tag over them and over the pending sign-in or session it serves. The expiry SHALL be one hour ahead for a sign-in and five minutes for other purposes. The system SHALL check the tag and expiry, record the challenge's digest under a unique key in the verifying transaction and refuse a recorded digest. No cookie SHALL carry a challenge. After a refusal as expired, the page SHALL restart the ceremony with new options.

#### Scenario: A challenge used twice

- **WHEN** a second response arrives for a challenge that already verified
- **THEN** the system refuses it and creates no second session

#### Scenario: A challenge for another purpose

- **WHEN** a response for a sign-in carries a registration challenge, or a second-step challenge of another pending sign-in
- **THEN** the system refuses it

#### Scenario: An expired challenge

- **WHEN** a response arrives after its challenge's expiry, an hour for a sign-in and five minutes for any other purpose
- **THEN** the system refuses it
- **AND** the page asks for new options and starts the ceremony again

#### Scenario: Autofill waits on an open page

- **WHEN** the sign-in page stays open with autofill waiting, and the person picks a saved passkey 50 minutes later
- **THEN** the passkey signs in with the challenge that the page received first

#### Scenario: Autofill outlives its challenge

- **WHEN** the person picks a saved passkey more than an hour after the page received its challenge
- **THEN** the system refuses the expired challenge, and the page asks for new options and waits in autofill again

#### Scenario: Options for a passkey sign-in

- **WHEN** the sign-in page asks for options for a passkey sign-in
- **THEN** the system reads no account, and its only write is the network address's rate-limit counter

### Requirement: Sign-in factor routes accept only same-origin requests

Every route that verifies a passkey, an authenticator-app code, a code-key signature or an email check, and every route that changes a factor or a code key, SHALL refuse a request that the browser marks with a `Sec-Fetch-Site` other than `same-origin`. Without that header, it SHALL refuse a request whose `Origin` does not match its host. The form nonce or the session's CSRF proof SHALL stay required.

#### Scenario: A cross-site request

- **WHEN** another site's page submits a passkey response or an authenticator-app code to a verify route, and the browser marks it `cross-site`
- **THEN** the system refuses it and changes nothing

#### Scenario: An older browser without fetch metadata

- **WHEN** a request carries no `Sec-Fetch-Site` and its `Origin` matches its host
- **THEN** the origin check passes, and the form nonce or CSRF proof still decides

### Requirement: An account with a factor needs it after the emailed code

When an account holds a passkey or an authenticator app, a correct emailed code SHALL NOT create an owner session. It SHALL open the second step in the same browser: bound to an HTTP-only cookie, carrying the app's form nonce, lasting 10 minutes, with five tries. A passkey of the account, with or without user verification, or the authenticator app's code SHALL complete it. Every path that would create an owner session for such an account SHALL take it. The device cookie SHALL NOT skip it.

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
- **THEN** no session is created, and the second step offers only the factors and its fallbacks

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

### Requirement: An invitation for an existing owner waits for the second step

When an existing owner whose account holds a passkey or an authenticator app redeems an invitation, the system SHALL run the second step before it admits the invitation. It SHALL consume the invitation, create the session and create any grant only in the transaction that completes the second step. A refused or expired step SHALL leave the invitation unused. An account pending enrolment SHALL admit no invitation until a factor is added.

#### Scenario: An existing owner with a factor redeems an invitation link

- **WHEN** an owner with a factor presses the button on an invitation page
- **THEN** the browser receives the second step, and the invitation is still unused
- **AND** completing the step admits the invitation and creates the session in one transaction

#### Scenario: The second step for an invitation is refused

- **WHEN** the second step that an invitation opened expires or runs out of tries
- **THEN** the invitation is unused and its link still works

#### Scenario: An account pending enrolment redeems an invitation

- **WHEN** an owner whose account is pending enrolment presses the button on an invitation page
- **THEN** the invitation stays unused and the page asks the owner to add a passkey or an authenticator app first

### Requirement: An authenticator app is optional and used once per code

An owner MAY add one authenticator app; the system SHALL NOT require one. Its 160-bit secret SHALL be saved only after the owner enters a current code. The system SHALL store the secret encrypted under a key ring of its own, bound to the account and the authenticator. It SHALL accept a code from the previous, current or next 30-second step, only when that step is later than the last step it accepted for the authenticator. An authenticator-app code SHALL NOT sign in without the emailed code.

#### Scenario: An owner adds an authenticator app

- **WHEN** an owner scans the QR code on Home and enters the app's current code
- **THEN** the authenticator app is saved

#### Scenario: An owner skips the authenticator app

- **WHEN** an owner chooses "Not now"
- **THEN** nothing is saved and the owner signs in as before

#### Scenario: A code used twice

- **WHEN** a code that the system accepted is entered again
- **THEN** the system refuses it

#### Scenario: An older code after a newer one

- **WHEN** a code from an earlier step arrives after the system accepted a code from a later step
- **THEN** the system refuses it

#### Scenario: A phone clock one step off

- **WHEN** the app's clock is one 30-second step ahead of or behind the server's
- **THEN** the system accepts the code

#### Scenario: A copy of the database

- **WHEN** someone reads the factor tables without the secret key ring
- **THEN** they cannot compute an authenticator-app code

### Requirement: Authenticator-app tries are bounded

The system SHALL count each authenticator-app try before comparing it. At the second step a miss SHALL take the code-miss budgets and one of the step's tries. Under an owner session a miss SHALL take only that session's budget of 10. After 100 consecutive misses the system SHALL lock the app, keep counting it as a factor and email the owner. An accepted code SHALL reset the count. The operator's unlock SHALL NOT unlock the app or skip the second step.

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

### Requirement: Code keys use one derivation shared with the tenant lock

Every client SHALL derive a code key the same way in both repositories. It SHALL remove each space, tab, line feed, carriage return and hyphen-minus, upper-case ASCII letters, require 26 RFC 4648 Base32 characters with zero trailing bits and decode 16 bytes. It SHALL run HKDF-SHA256 with a salt of 32 zero bytes and an info of the label `evermatter/lock/v1/signin/code`, a zero byte, the tenant ID's 16 bytes and the version as 4 big-endian bytes, and use the 32-byte output as an Ed25519 seed.

#### Scenario: The shared vector

- **WHEN** a client derives the code `AAAQEAYEAUDAOCAJBIFQYDIOB4` for tenant `00000000-0000-4000-8000-000000000001` and version 1
- **THEN** the seed is `9d5d495692b88275a8a049cb29753a5b1a17448fc7259db70713a056c9f4a659`
- **AND** the public key is `3d32fae6018856b82e6ab795664037c710b50495d765ce328a13e3e532b2c739`

#### Scenario: Another version or another account

- **WHEN** the same code is derived for version 2, or for tenant `00000000-0000-4000-8000-000000000002` and version 1
- **THEN** the public keys are `b4a60f5e6a6d33b645439278e3bba00e71a0cb949e8e4b62f4c86e9e98c66d99` and `4e0dd5b581804bf175059225495ea16899b0c2b5cd763fc4338a1dee9ac1d62d`

#### Scenario: A typed code

- **WHEN** a person types `aaaq-eaye-auda-ocaj-bifq-ydio-b4` with a space at each end
- **THEN** the client derives the same public key as the shared vector

#### Scenario: A malformed code

- **WHEN** a code has 25 characters, a character outside the alphabet such as `0`, a no-break space, or non-zero trailing bits such as `AAAQEAYEAUDAOCAJBIFQYDIOBB`
- **THEN** the client refuses it before any request

#### Scenario: The challenge signature

- **WHEN** a client proves the shared vector's code over the challenge bytes `a0` to `bf`
- **THEN** it signs with pure Ed25519 the label `evermatter/signin/v1/code-challenge`, a zero byte, the tenant ID's 16 bytes, the version as 4 big-endian bytes and the challenge
- **AND** the signature is `697ae5a047d2352904ba3e1bd62970b07f79ab13bca98c2948c5fcdb20c072628bbe6d0f048805b887a8877eb2aa8ad3a600afb9212c655deb2240d3123bd809`

### Requirement: Recovery and contact codes are stored only as public keys

For each recovery or contact code, the system SHALL store only its derived public key and a version unique within the account, and SHALL NOT receive or store a code or a hash of one. An account SHALL hold one active code key of each kind at most. The first passkey or authenticator app SHALL issue a recovery code only when no recovery code key is active, saved with the factor or not at all. While the tenant lock is on, code keys SHALL change only with its ceremony proof.

#### Scenario: The first factor issues a recovery code

- **WHEN** an owner without a factor or a code key adds a passkey or an authenticator app
- **THEN** Home shows a new recovery code and asks the owner to enter it back
- **AND** the factor and the recovery code's key are saved together, or neither is

#### Scenario: A first factor on an account that has a recovery code

- **WHEN** an owner whose account holds an active recovery code key adds a first passkey after a recovery
- **THEN** no new recovery code is issued

#### Scenario: Replacing the recovery code

- **WHEN** an owner without the tenant lock replaces the recovery code
- **THEN** the new key is added and the old one revoked in one transaction
- **AND** the old code fails at the next recovery attempt

#### Scenario: The last recovery code key

- **WHEN** an account with a factor asks to revoke its recovery code key without a replacement
- **THEN** the system refuses

#### Scenario: The tenant lock is on

- **WHEN** a request to add, revoke or replace a code key arrives without the tenant lock's ceremony proof while the lock is on
- **THEN** the system refuses it

#### Scenario: The server never sees a code

- **WHEN** a client adds a code key or recovers the account
- **THEN** each request carries public keys, versions or signatures, and no code

### Requirement: A recovery code recovers the sign-in account

From the second step, the system SHALL let a person recover with a recovery or contact code. It SHALL return the tenant ID, each active code key's ID and version and a challenge, and recover on any valid signature, at most one per key. Recovery SHALL revoke every passkey, the authenticator app, every owner session and every assistant grant but no service credential, set pending enrolment, create a recovery session and set the device cookie. It needs no lost factor and nothing the operator holds.

#### Scenario: An owner who lost every passkey recovers

- **WHEN** an owner types the correct emailed code, chooses recovery and types the recovery code
- **THEN** every passkey is revoked, the authenticator app is removed, every owner session ends, and the browser receives a recovery session
- **AND** the owner is emailed that the account was recovered, with the disconnected apps listed

#### Scenario: The page cannot tell which code it holds

- **WHEN** a person types a code for an account with a recovery code key and a contact code key
- **THEN** the page sends a signature with each active code key in one call, and the system checks each against its own key
- **AND** the call counts as one try, and the challenge returns no public key

#### Scenario: A thief's app connection

- **WHEN** someone used a stolen passkey to connect an assistant, and the owner then recovers the account
- **THEN** that assistant's grant is revoked with every other grant, and its next request reaches no cell

#### Scenario: A service credential after a recovery

- **WHEN** an account that holds an operator-issued service credential is recovered
- **THEN** the credential is not revoked, reaches no cell while the account is pending enrolment, and works again after a new factor

#### Scenario: A trusted person's contact code

- **WHEN** an owner recovers with the contact code that a trusted person returned
- **THEN** the account is recovered as with the recovery code

#### Scenario: A wrong recovery code

- **WHEN** a person types a code that matches no active code key
- **THEN** the system refuses it, takes one of the second step's tries and the code-miss budgets, and changes nothing

#### Scenario: Recovery without the mailbox

- **WHEN** a browser without a second step asks for a recovery challenge
- **THEN** the system refuses it

#### Scenario: The code holder's browser

- **WHEN** strangers later spend the account's daily budget
- **THEN** the browser that recovered draws its own budget, as a browser with a device cookie does

#### Scenario: What recovery keeps

- **WHEN** an account is recovered from an app's window
- **THEN** its code keys stay
- **AND** the app's request is not resumed, and the page tells the person to start again from the app once a factor is added

### Requirement: A recovered account and its apps reach no cell until a new factor

While an account is pending enrolment, the system SHALL refuse every assistant token and service credential of the account, and a correct emailed code SHALL give only a recovery session, switch on or off. A recovery session SHALL have its own table and cookie, last one hour and reach only Home's recovery view, factor enrolment and sign-out. When the account holds an active code key, enrolment SHALL also need that key's signature in the session. Adding a factor SHALL end pending enrolment.

#### Scenario: An emailed code after a recovery

- **WHEN** someone types the correct emailed code for an account pending enrolment, with the switch on or off
- **THEN** the browser receives a recovery session and no owner session

#### Scenario: An assistant during pending enrolment

- **WHEN** an assistant presents a token of an account pending enrolment, including one issued in a race with the recovery
- **THEN** the gateway refuses it and reaches no cell
- **AND** the gateway refuses the account's service credentials the same way
- **AND** an app that starts a new authorization reaches a page that says "Sign in on Home to finish recovery"

#### Scenario: A recovery session reaches no cell

- **WHEN** a browser with only a recovery session asks for consent, an app grant, an export, a capture or anything else that reaches a cell
- **THEN** the system treats it as signed out and creates nothing

#### Scenario: A mailbox alone after a recovery

- **WHEN** a recovery session that came from an emailed code alone tries to add a passkey on an account with an active code key
- **THEN** the system asks for the code first and saves nothing without its signature

#### Scenario: The owner adds a factor

- **WHEN** a recovery session with a code-key signature and a mailbox proof adds a passkey or an authenticator app
- **THEN** pending enrolment ends, the recovery session ends and the browser receives an owner session
- **AND** Home asks the owner to replace the recovery code that was used and to connect the apps again

### Requirement: An account without a factor proves its mailbox to change sign-in

An account without a factor SHALL add its first passkey or authenticator app, or add, replace or revoke a code key, only with a mailbox proof in that owner or recovery session: its own emailed-code, unexpired-invitation or recovery sign-in, or a passed email check. Each proof SHALL authorise one operation within 10 minutes. The check's code SHALL go to the account address, live 15 minutes, allow five tries and bind to the session that asked. Misses SHALL take the session's budget.

#### Scenario: A stolen session tries to add a passkey

- **WHEN** someone with a stolen owner session of an account without a factor, signed in more than 10 minutes ago, starts adding a passkey
- **THEN** a code goes to the owner's current address, and without it nothing is saved

#### Scenario: A new owner adds a passkey right after sign-in

- **WHEN** an owner signs in with the emailed code and adds a first passkey within 10 minutes
- **THEN** no second email is sent, and the passkey and the new recovery code's key are saved
- **AND** a second operation that needs a mailbox proof in that session asks for an emailed code

#### Scenario: The owner adds a first passkey later

- **WHEN** an owner without a factor, signed in more than 10 minutes ago, starts adding a passkey, enters the emailed code and confirms the passkey
- **THEN** the passkey and the new recovery code's key are saved

#### Scenario: A new member adds a passkey right after an invitation

- **WHEN** a person signs in through an invitation link and adds a first passkey within 10 minutes
- **THEN** no second email is sent, and the passkey and the new recovery code's key are saved

#### Scenario: A code key on an account without a factor

- **WHEN** an owner without a factor, whose sign-in proof is used or older than 10 minutes, asks to replace or revoke a code key
- **THEN** a code goes to the owner's current address, and without it no code key changes

#### Scenario: A code from another session

- **WHEN** an email check's code is entered in a session other than the one that asked for it
- **THEN** the system refuses it

#### Scenario: A passed check used twice

- **WHEN** a passed email check has authorised one enrolment, and the session asks to enrol again
- **THEN** the system asks for a new emailed code

### Requirement: Changing factors needs a recent factor check

On an account with a passkey or an authenticator app, adding or removing a factor or a code key SHALL need a passkey or authenticator-app check in that session within 15 minutes, or the tenant lock's ceremony proof for its calls; without a factor, the mailbox proof replaces the check. A verified passkey registration or confirmed authenticator-app enrolment SHALL count as a check in its session. Removing the last factor SHALL need the owner to confirm that the emailed code alone will sign in.

#### Scenario: A stolen session adds a passkey

- **WHEN** a session whose last factor check is older than 15 minutes asks to add a passkey to an account with a factor
- **THEN** the system asks for a passkey or the authenticator app first

#### Scenario: The authenticator app right after a first passkey

- **WHEN** an owner adds a first passkey and, within 15 minutes, adds an authenticator app in the same session
- **THEN** Home asks for no further check, and the app is saved after its confirming code

#### Scenario: Removing the last factor

- **WHEN** an owner removes the account's only passkey and has no authenticator app
- **THEN** Home warns that the emailed code alone will sign in, and removes it only after the owner confirms

### Requirement: A first factor keeps only the session that added it

A first factor takes an account from no factor to one, even after removal or reset. The transaction SHALL keep only the owner session that adds it, and SHALL end every approved app authorization that is not yet exchanged. Recovery replaces the recovery session with an owner session. Connected apps, access-log codes and access-log sessions SHALL stay. A further factor SHALL end no session. Unless the factor comes from recovery, Home and the email SHALL say that other browsers were signed out.

#### Scenario: Two browsers and a first passkey

- **WHEN** an owner is signed in on two browsers and adds the account's first factor on one of them
- **THEN** that browser stays signed in and the other one must sign in again with the factor
- **AND** Home says "Other browsers are signed out." and the email says so too

#### Scenario: An app waits for consent in the other browser

- **WHEN** the other browser approves an app after the first factor is saved, or approved it before and the app has not exchanged its code
- **THEN** the app receives no tokens from that approval
- **AND** apps that were already connected stay connected

#### Scenario: The same browser approved an app just before

- **WHEN** an owner session approves an app and adds the first factor before the app exchanges its code
- **THEN** the app receives no tokens for that code
- **AND** the app asks for consent again

#### Scenario: Two sessions add a first factor at the same time

- **WHEN** two sessions of an account without a factor each save one at the same time
- **THEN** one is saved and its session stays signed in
- **AND** the other session is ended and its factor is not saved

#### Scenario: A second factor

- **WHEN** an owner whose account holds a passkey adds an authenticator app
- **THEN** every session of the account stays signed in

### Requirement: Sign-in serves the tenant lock's ceremonies

Under an owner session, sign-in SHALL offer the tenant lock: finding and listing passkeys with their status, revoking one, completing a re-key by revoking every passkey except the kept ones and replacing every code key, changing code keys, checking an authenticator-app code, the email check and how the session authenticated. A change SHALL need a ceremony proof, and a revoked passkey keeps its key wrap. The lock's turn-on SHALL need a passed email check, never the session's own sign-in.

#### Scenario: A re-key keeps one passkey

- **WHEN** the tenant lock completes a re-key that keeps its ceremony's passkey, on an account with an authenticator app
- **THEN** one passkey remains, every old code key is revoked, the new code keys are active, and the owner signs in with the passkey or with the emailed code and the authenticator app

#### Scenario: A re-key without a secret

- **WHEN** the tenant lock completes a re-key that keeps no passkey, with a proof by the new cell's ceremony key, on an account without an authenticator app
- **THEN** every passkey is revoked, the new code keys replace the old ones, and the emailed code alone signs in

#### Scenario: A re-key keeps a passkey enrolled during it

- **WHEN** the tenant lock completes a re-key whose `keep` names a passkey that the owner enrolled during the re-key
- **THEN** that passkey stays active and every passkey not in `keep` is revoked

#### Scenario: The tenant lock calls under a recovery session

- **WHEN** the tenant lock calls any of these operations with a recovery session
- **THEN** sign-in refuses, and the call can run once a new factor has created an owner session

#### Scenario: The tenant lock revokes one passkey

- **WHEN** the tenant lock revokes one passkey with a valid proof
- **THEN** that passkey no longer signs in and the others still do

#### Scenario: The unlock looks up its passkey

- **WHEN** the tenant lock looks up a credential ID that recovery revoked
- **THEN** sign-in reports the passkey as revoked, with the time and the cause

#### Scenario: Turning the lock on

- **WHEN** the tenant lock asks for an email check and the owner enters the emailed code
- **THEN** sign-in reports one passed check, which the lock's turn-on consumes

#### Scenario: Turning the lock on right after sign-in

- **WHEN** an owner who signed in with the emailed code less than 10 minutes ago turns the lock on
- **THEN** sign-in reports no passed check, and the lock sends a fresh emailed code before it turns on

### Requirement: Sign-in verifies the tenant lock's ceremony proofs

Sign-in SHALL accept a ceremony proof only when its Ed25519 signature covers the label `evermatter/signin/v1/ceremony-proof`, a zero byte and the RFC 8785 JSON of the version, operation, cell, calling session's ID, argument hash, challenge, issue time and an expiry at most 300 seconds later. Sign-in SHALL take the cell from the account-to-cell mapping, or a re-key's new cell for its completion, and verify with that cell's ceremony key only. It SHALL refuse an expired or reused proof.

#### Scenario: A proof used twice

- **WHEN** a second call arrives with a proof that already authorised a call
- **THEN** sign-in refuses it and changes nothing

#### Scenario: A proof for other arguments

- **WHEN** a call carries a proof whose operation or argument hash differs from the call
- **THEN** sign-in refuses the call

#### Scenario: A proof for another account's cell

- **WHEN** a proof was signed for another account's cell, or by another cell's ceremony key
- **THEN** sign-in refuses the call

#### Scenario: A re-key's completion signed by the old cell

- **WHEN** the tenant lock completes a re-key with a proof by the account's current cell key instead of the new cell's
- **THEN** sign-in refuses the call and revokes nothing

#### Scenario: An expired proof

- **WHEN** a call arrives after its proof's expiry, or with an expiry more than 300 seconds after the issue time
- **THEN** sign-in refuses the call and changes nothing

#### Scenario: The shared proof vector

- **WHEN** the ceremony seed is the bytes `20` to `3f` and the proof covers revoking credential `AQIDBAUGBwg` for cell `abcdefghijklmnop`, session `00000000-0000-4000-8000-000000000010`, challenge bytes `c0` to `df`, issue time 1798761600 and expiry 1798761900
- **THEN** the signature is `76436ba1cdb7cba567092b7cd8c0c380b451dbbdef55a60d43ef6bb67065f913444e4da60d3fd52283cffa0f48db64c04fce9016cbb33ee6ce2b1e161c46ab05`

#### Scenario: The same arguments in another order

- **WHEN** the tenant lock signs a `keep` list in one order and calls with the same credential IDs in another order
- **THEN** both give the same argument hash and the call is accepted

#### Scenario: The kept passkeys in code-unit order

- **WHEN** `keep` is `bQ` and `Cw`, and the only new code key is a recovery key of version 2 with the shared vector's second public key
- **THEN** `keep` sorts as `Cw`, `bQ`, and the argument hash is `9afe60fb3d4ddfbe45f113cab32dcea839f00fb67986de3141c76b1cc00f519e`

### Requirement: Every factor change is announced to the owner

Each added, removed or locked factor, recovery, code-key change and counter refusal SHALL queue one email to the account address, in the transaction of the change. The email SHALL name the change, its time and the factor's name, say what to do if the owner did not make it and link Home. Each change SHALL record a content-free event.

#### Scenario: An owner adds a passkey

- **WHEN** an owner adds a passkey named "Work laptop"
- **THEN** one email names "Work laptop", the time, and what to do if the owner did not add it

#### Scenario: Events carry no secret

- **WHEN** the system records a factor, recovery, email-check or proof event
- **THEN** the event holds no code, no secret, no public key, no credential ID and no email address

### Requirement: Factors roll out behind a switch

Before any account can enrol, a release SHALL refuse an account with a factor or pending enrolment an emailed code alone, in code and by a trigger on owner-session inserts, and an email change. `EXOMEM_SIGN_IN_FACTORS` SHALL default to `off`; while it is `off`, the system SHALL offer no passkey sign-in on the email step and no recommendation or first-factor enrolment to an account that never held a factor. Every rule here SHALL bind an account with a factor or pending enrolment, switch or not.

#### Scenario: A rollback after owners added factors

- **WHEN** the feature release is rolled back to the preparatory release and an owner with a passkey types the correct emailed code
- **THEN** no session is created, and the page says that sign-in for this account is unavailable for now
- **AND** an email change for that account is refused the same way

#### Scenario: A path that skips the second step

- **WHEN** any code path inserts an owner session without a passkey or the authenticator app among its methods, for an account with a factor or pending enrolment
- **THEN** the database refuses the insert and no session exists
- **AND** a session for a marketplace reviewer's tenant is not refused

#### Scenario: A session insert during pending enrolment

- **WHEN** any code path inserts an owner session for an account pending enrolment, whatever its methods
- **THEN** the database refuses the insert
- **AND** the enrolment that ends pending enrolment clears it before it creates the owner session

#### Scenario: A locked authenticator app

- **WHEN** an account's only factor is a locked authenticator app and a code path inserts an owner session from the emailed code alone
- **THEN** the database refuses the insert

#### Scenario: A sign-in in a race with a recovery

- **WHEN** a sign-in and a recovery of the same account run at the same time
- **THEN** they take the account's lock in turn, and no owner session from before the recovery survives it

#### Scenario: The switch is turned off after owners added factors

- **WHEN** the switch is `off` and an owner with a passkey types the correct emailed code
- **THEN** the browser receives the second step, not a session

#### Scenario: The switch is off for an account pending enrolment

- **WHEN** the switch is `off` and an owner whose account is pending enrolment signs in with the emailed code
- **THEN** the owner can add a passkey or an authenticator app after the email check and the code-key signature

#### Scenario: Accounts that exist before the switch

- **WHEN** the switch turns `on`
- **THEN** every existing account signs in as before until its owner adds a factor

### Requirement: The switch can name single accounts

`EXOMEM_SIGN_IN_FACTORS` MAY hold tenant IDs, separated by commas. It SHALL then be on for those accounts alone, and every other account SHALL be answered as while it is `off`, with one exception: `/api/exomem/access/passkey` answers its passkey with `FACTOR_REFUSED` instead of 404. A value that is neither `on` nor a tenant ID SHALL name no account.

#### Scenario: The switch names one account

- **WHEN** the switch holds the tenant ID of one account
- **THEN** that account can add its first factor and is shown the recommendation, and every other account is answered as while the switch is `off`
- **AND** the email step of the sign-in page, of the setup page and of an app's window shows passkey sign-in only when the page's address carries `passkey=trial`

#### Scenario: A passkey of an account that is not named

- **WHEN** the switch names one account, and a passkey of another account signs in on its own
- **THEN** `/api/exomem/access/passkey/options` gives a challenge, because it cannot know the account
- **AND** `/api/exomem/access/passkey` answers as for any refused passkey, with `FACTOR_REFUSED`, and creates no session
- **AND** the passkey keeps working as that account's second step

## MODIFIED Requirements

### Requirement: An owner's sign-in code signs in only the window that asked

The system SHALL accept an owner's code only from the browser that holds the email's browser proof. A correct code SHALL consume the token. For an account without a factor, it SHALL sign in that browser and resume its live OAuth continuation. For an account with a passkey or an authenticator app, it SHALL open the second step. For an account pending enrolment, it SHALL create a recovery session. Nothing but the code signs in from a sign-in email.

#### Scenario: App window signs in with the code

- **WHEN** a person whose account has no factor starts sign-in from an app's window and types the correct code from the email in that window
- **THEN** that window receives a session and continues to the waiting app's consent step
- **AND** the code no longer works

#### Scenario: An account with a factor opens the second step

- **WHEN** a person whose account has a passkey or an authenticator app types the correct code in the window that asked
- **THEN** that window receives the second step and no session
- **AND** the code no longer works

#### Scenario: An account pending enrolment receives a recovery session

- **WHEN** a person whose account is pending enrolment types the correct code in the window that asked
- **THEN** that window receives a recovery session and no owner session

#### Scenario: Code from another browser is refused

- **WHEN** a correct code is submitted from a browser that lacks the email's browser proof
- **THEN** the system refuses it without consuming the token

#### Scenario: A used or superseded code is refused

- **WHEN** the code was used, or a newer sign-in email to the same browser superseded it
- **THEN** its code is refused

#### Scenario: Token safeguards remain in force

- **WHEN** the code's token is expired, revoked, consumed, superseded, undelivered or bound to an unavailable or different tenant
- **THEN** the code cannot sign in
- **AND** concurrent correct attempts create at most one session or second step

#### Scenario: A start receipt reaches the authentication boundary

- **WHEN** a caller presents the start request's receipt instead of a code
- **THEN** the system creates no session

#### Scenario: The app's authorization expired

- **WHEN** a correct code arrives with a form nonce whose authorization has expired
- **THEN** the browser is signed in, after the second step when the account has a factor, and sent to the expired-request page, which tells the person to start again from the app

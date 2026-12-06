## ADDED Requirements

### Requirement: Existing users can request a non-enumerating sign-in code

An identity that already owns an active Exomem tenant SHALL be able to request a short-lived, single-use sign-in code by email. The public response MUST be indistinguishable for known and unknown addresses, and requesting a code MUST NOT create an account or tenant.

#### Scenario: Existing Exomem owner requests a code

- **WHEN** an existing owner submits their normalized email within rate limits
- **THEN** the system sends a short-lived single-use sign-in code and returns the generic acknowledgement

#### Scenario: Unknown address requests a code

- **WHEN** an address with no Exomem tenant submits the same request
- **THEN** the system returns the same generic acknowledgement without creating identity, tenant or entitlement
- **AND** the email to that address says what happens next: a waitlist place, a start code, or a pending invitation

### Requirement: Every accepted start request ends with an outcome email

Every request with a well-formed address that passes the bot check and the rate limits SHALL end with an email to the submitted address that states what happens for that address. A waiting or invited address that repeats a request inside the same fixed 15-minute window SHALL queue nothing new, and the email of that window stands. A request whose address cannot be used SHALL be refused with `invalid_email` after the bot check.

#### Scenario: Invited address without an account requests a code

- **WHEN** an address with a live, unused, non-self-serve invitation and no tenant submits the request
- **THEN** the system queues an invitation-waiting email that carries a fresh code for that invitation and names when the invitation expires
- **AND** the fresh code replaces every earlier code and link for the invitation, and the email says so
- **AND** the invitation's expiry, kind, entitlement and place in capacity do not change
- **AND** the system replaces the invitation's token at most once per fixed 15-minute window: a repeat inside the window queues nothing new and leaves the code of that window's email working
- **AND** only the newest token is ever emailed: an invitation email that was queued with an earlier token is cancelled
- **AND** while an email that carries the invitation's current token is being sent, the system queues nothing and leaves the token unchanged, so the email in flight never carries a dead code
- **AND** the address does not join the waitlist

#### Scenario: Waiting person asks again

- **WHEN** a person who already waits submits the request again
- **THEN** their entry keeps its place and no second entry exists
- **AND** the system queues a still-waiting email, at most one per fixed 15-minute window per entry
- **AND** a repeat inside the same window queues nothing new, because the still-waiting email of that window already went out
- **AND** the email reveals no queue position

#### Scenario: Address the server cannot use

- **WHEN** an address passes the browser's email check but is not shaped like an email address on the server, such as a host without a dot
- **THEN** the system answers `400` with `invalid_email` after the bot check and queues nothing
- **AND** the page asks the person to check the address and does not say that an email was sent
- **AND** the answer depends on the address's shape only, so it reveals nothing about any account

### Requirement: Sign-in emails carry a code and no link

The owner sign-in email, the start email and the invitation-waiting email SHALL carry a six-digit code and no link that signs in. Each code SHALL derive from a single-use token that never leaves the server, and each subject SHALL begin with the code, in one subject that these emails share. The system SHALL offer no route that redeems a sign-in link.

#### Scenario: The owner sign-in email

- **WHEN** an owner requests sign-in
- **THEN** the email's subject begins with the code
- **AND** neither the text nor the HTML part holds the token or a link to the sign-in page

#### Scenario: A new person's start email

- **WHEN** a new address is admitted by a browser's start request
- **THEN** the start email carries the start code, under the shared subject, and no link

#### Scenario: A sign-in link from an older email

- **WHEN** a signed-out browser opens the sign-in page with a link token in its fragment
- **THEN** the page removes the token from the address bar and redeems nothing
- **AND** the page asks for the email, with one line that says sign-in links no longer work

#### Scenario: A signed-in browser opens an older link

- **WHEN** a browser with a valid session opens the sign-in page with a link token in its fragment
- **THEN** the page removes the token from the address bar and goes to Home

### Requirement: An email that no browser asked for keeps its invitation link

An email that no browser's start request asked for SHALL carry a link to the invitation page and no code: an operator, friend or covered invitation, a place-opened email, and a start or invitation row without browser proof. The invitation page SHALL redeem nothing until the person presses its button.

#### Scenario: An invitation that nobody asked to start

- **WHEN** an operator sends an invitation, or a waiting person's place opens
- **THEN** the email carries a link to the invitation page and no code
- **AND** opening the link redeems nothing until the person presses the page's button

### Requirement: An owner's sign-in code signs in only the window that asked

The system SHALL accept an owner's code only from the browser that holds the email's browser proof. A correct code SHALL sign in that browser, consume the token and resume that browser's live OAuth continuation.

#### Scenario: App window signs in with the code

- **WHEN** a person starts sign-in from an app's window and types the correct code from the email in that window
- **THEN** that window receives a session and continues to the waiting app's consent step
- **AND** the code no longer works

#### Scenario: Code from another browser is refused

- **WHEN** a correct code is submitted from a browser that lacks the email's browser proof
- **THEN** the system refuses it without consuming the token

#### Scenario: A used or superseded code is refused

- **WHEN** the code was used, or a newer sign-in email superseded it
- **THEN** its code is refused

#### Scenario: The app's authorization expired

- **WHEN** a correct code arrives with a form nonce whose authorization has expired
- **THEN** the browser is signed in and sent to the expired-request page, which tells the person to start again from the app

### Requirement: An owner's code tries and failures are bounded

The system SHALL count each code try before comparing it and MUST refuse a token's code after five tries. A failed code SHALL draw on a daily failure budget per account and an hourly failure budget of 50 per network address. While either is spent, the system MUST refuse codes from it, and a new sign-in email SHALL NOT reset it.

#### Scenario: Parallel guesses are capped

- **WHEN** many wrong codes for one token arrive at the same time
- **THEN** at most five are compared
- **AND** the token's code is refused afterwards even when correct

#### Scenario: Spent account budget refuses every code for the account

- **WHEN** an account's daily code failure budget is spent
- **THEN** a correct code for that account is refused, from a new sign-in email too
- **AND** browsers already signed in and connected apps keep working

#### Scenario: Spent network budget refuses codes from that network address

- **WHEN** a network address has failed 50 codes in an hour
- **THEN** a correct code from it is refused
- **AND** the same code from another network address is accepted

#### Scenario: A typo keeps the remaining tries

- **WHEN** a wrong code is refused
- **THEN** the browser keeps its browser proof, so a corrected code still completes in that browser

### Requirement: A new person's code admits the invitation in the window that asked

The start email and the invitation-waiting email SHALL derive their codes under a label of their own for each purpose. The system SHALL accept a new person's code only from the browser that requested the email, and a correct code SHALL admit the invitation, including a live OAuth continuation.

#### Scenario: App window admits a new person with the code

- **WHEN** a new person starts from an app's window with an email address that has a live covered invitation, and types the correct code from the invitation email in that window
- **THEN** that window receives a session, the invitation is used, and the app that asked receives its authorization code
- **AND** the code no longer works

#### Scenario: A paid invitation continues at checkout

- **WHEN** the correct code of a paid invitation is typed in a window that holds a live app request
- **THEN** the window receives a session and continues to the consent page without a grant
- **AND** the app's request stays open until the person completes checkout

#### Scenario: A new person's code from another browser is refused

- **WHEN** a correct code is submitted from a browser that did not request the email
- **THEN** the system refuses it without counting a try against the invitation

#### Scenario: Another purpose's code is refused

- **WHEN** the code of a start email is submitted for the same invitation as an invitation email's code, or the reverse
- **THEN** the system refuses it

#### Scenario: The app's request is gone

- **WHEN** a correct code arrives with a form nonce whose app request expired
- **THEN** the invitation is admitted, the browser is signed in and the person goes to the expired-request page

#### Scenario: A window has no app request

- **WHEN** a correct code arrives with no form nonce
- **THEN** the invitation is admitted with the monthly update email off

### Requirement: A new person's code tries and failures are bounded

The system SHALL count each try of a new person's code before comparing it, and MUST refuse an invitation token's code after five tries. A failed code SHALL draw on a daily budget of 20 per email address and an hourly budget of 50 per network address. While either is spent, the system MUST refuse codes from it. A new token restarts the count of tries; a repeat request that moves the browser binding keeps it.

#### Scenario: Parallel guesses at a new person's code are capped

- **WHEN** 20 wrong codes for one invitation token arrive at the same time
- **THEN** at most five are compared
- **AND** the token's code is refused afterwards even when correct

#### Scenario: Spent email budget refuses every code for that address

- **WHEN** an email address's daily code failure budget is spent
- **THEN** a correct code for that email address is refused, from a new start email too

#### Scenario: A guesser spreads tries over many email addresses

- **WHEN** one network address has failed 50 codes in an hour, whichever email addresses they were for
- **THEN** a correct code from that network address is refused
- **AND** the same code from another network address is accepted

#### Scenario: A right code costs nothing

- **WHEN** a correct code is accepted
- **THEN** neither the email address's budget nor the network address's budget changes

#### Scenario: A repeat request keeps the spent tries

- **WHEN** a repeat request for the same email address moves the browser binding inside the reply window
- **THEN** the new browser's code tries start at the count the token already spent

#### Scenario: A new token restarts the count

- **WHEN** a new token replaces the invitation's earlier one
- **THEN** the count starts again, and the earlier token's code is refused

### Requirement: The code step signs in on the sixth digit

The step that waits for the email SHALL draw six slots over one native text input named "Sign-in code", with `autocomplete="one-time-code"` and `inputmode="numeric"`. The input SHALL take the focus when the step opens, keep digits only, and send the code when it holds six. The step SHALL show the sender and the shared subject with the digits hidden, the address with a way to change it, and an app's name in the heading of an app's sign-in.

#### Scenario: A pasted code with a space

- **WHEN** the person pastes "418 290" into the field
- **THEN** the six digits fill the slots and the step sends "418290" at once

#### Scenario: A wrong code

- **WHEN** the server refuses a code
- **THEN** the slots clear, the field keeps the focus, and one line says that the code did not work
- **AND** the screen reader hears that line

#### Scenario: Waiting for the email

- **WHEN** a minute has passed since the request and the code can still work
- **THEN** the step adds one line that says to look in spam

#### Scenario: Reduced motion

- **WHEN** the person's system asks for reduced motion
- **THEN** the caret does not blink, the slots do not pulse while checking, and a refused code does not shake

### Requirement: The code step names an expired code and too many tries without the server

The server's refusal SHALL stay one answer for every cause. The page SHALL say that a code expired once the browser proof's lifetime has passed since its own request, and that there were too many tries after the server refused five of its own tries for one email. In both cases the field SHALL lock and "Send again" SHALL become the step's main action.

#### Scenario: The fifth refusal

- **WHEN** the server refuses the fifth code of one email
- **THEN** the field locks, one line says there were too many tries, and "Send again" becomes the step's main action

#### Scenario: An expired code

- **WHEN** the browser proof's lifetime has passed since the request, including in a tab that slept in the background
- **THEN** the page sends no code, the field locks, one line says the code expired, and "Send again" becomes the step's main action

## REMOVED Requirements

### Requirement: Existing users can request a non-enumerating sign-in link

**Reason**: Sign-in emails carry a code and no link. The requirement returns as "Existing users can request a non-enumerating sign-in code" and "Every accepted start request ends with an outcome email", with every scenario kept and its link replaced by the code.

**Migration**: None for callers. The start route's request and answer are unchanged.

### Requirement: Sign-in links can complete in another browser

**Reason**: Sign-in emails carry a code and no link, so no link exists to complete in another browser. The code works only in the browser that asked, as it did before.

**Migration**: A person who opens the email in another browser asks for a new code there. Links in sign-in emails sent before the change expire 15 minutes after their request; the sign-in page redeems none of them and asks for the email.

### Requirement: A sign-in code finishes sign-in in the requesting window

**Reason**: The code and a link were one credential; now the code is the only form. The requirement returns as "An owner's sign-in code signs in only the window that asked", without the link.

**Migration**: None. The code route's request and answer are unchanged.

### Requirement: Sign-in code tries are bounded

**Reason**: A spent budget used to leave the link working. Without the link, a spent budget refuses every code it covers. The requirement returns as "An owner's code tries and failures are bounded".

**Migration**: None. The budgets and their values are unchanged.

### Requirement: A new person's start and invitation emails carry a sign-in code

**Reason**: Added by change `ready-every-assistant` while the emails also carried a link. It returns as "A new person's code admits the invitation in the window that asked" and "Sign-in emails carry a code and no link".

**Migration**: None.

### Requirement: New-person code tries are bounded

**Reason**: Added by change `ready-every-assistant` with the link as the way in while a budget is spent. It returns as "A new person's code tries and failures are bounded".

**Migration**: None. The budgets and their values are unchanged.

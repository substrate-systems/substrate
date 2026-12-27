## ADDED Requirements

### Requirement: Existing users can request a non-enumerating sign-in code

An identity that already owns an Exomem tenant SHALL be able to request a short-lived, single-use sign-in code by email. A start request MUST NOT create an account or tenant.

#### Scenario: Existing Exomem owner requests a code

- **WHEN** an existing owner submits their normalized email with a valid challenge token within rate limits
- **THEN** the system queues a sign-in code email and returns the generic acknowledgement

#### Scenario: Unknown address requests a code

- **WHEN** an address with no Exomem tenant submits the same request
- **THEN** the system returns the same acknowledgement, with a byte-identical `Set-Cookie`, and creates no identity, tenant or entitlement
- **AND** the response takes at least as long as the minimum response time
- **AND** the email to that address says what happens next: a waitlist place, a start code, or a pending invitation

### Requirement: The start answer is the same for every address

The start form SHALL answer every request that passes the challenge and the rate limits with the same 202 acknowledgement, cookie policy and minimum response time, whatever the address's account, admission or waitlist state. A browser or network retry signal MAY vary with that public limiter; it MUST NOT vary with address eligibility.

#### Scenario: Repeat requests and waitlist mode

- **WHEN** a waiting person asks again, a person with a live start link asks again, or the setting is `waitlist` and a place is free
- **THEN** the acknowledgement, the cookie and the minimum response time are the same as for every other outcome

#### Scenario: Request is rate limited

- **WHEN** the network, the browser or the address exceeds its limit
- **THEN** the system sends nothing
- **AND** the answer names only that limit and when to try again, the same for every address the limit covers

### Requirement: Every accepted start request ends with an outcome email

Every request with a well-formed address that passes the bot check and the rate limits SHALL end with an email to the submitted address that states what happens for that address. A waiting or invited address that repeats a request inside the same fixed 15-minute window SHALL queue nothing new, and the email of that window stands. A request whose address cannot be used SHALL be refused with `invalid_email` after the bot check.

#### Scenario: Invited address without an account requests a code

- **WHEN** an address with a live, unused, non-self-serve invitation and no tenant submits the request
- **THEN** the system queues an invitation-waiting email that carries a code of the request's own for the browser that asked, names when the invitation expires and prints when the code stops working
- **AND** the invitation's own token, expiry, kind, entitlement and place in capacity do not change, so the link in the invitation email keeps working
- **AND** a repeat inside the same window queues nothing new and lets the repeating browser use that window's code too, with its spent tries shared, until the new browser's deadline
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

The owner sign-in email, the start email and the invitation-waiting email SHALL carry a six-digit code and no link that signs in. Each code SHALL derive from a single-use credential of which the system stores only the digest, and each subject SHALL begin with the code, in one subject that these emails share. The system SHALL offer no route that redeems a sign-in link.

#### Scenario: The owner sign-in email

- **WHEN** an owner requests sign-in
- **THEN** the email's subject begins with the code
- **AND** neither the text nor the HTML part holds the token or a link to the sign-in page
- **AND** the queued email holds no token, only what the code is derived from at send

#### Scenario: A new person's start email

- **WHEN** a new address is admitted by a browser's start request
- **THEN** the start email carries the start code, under the shared subject, and no link

#### Scenario: A sign-in link from an older email

- **WHEN** a signed-out browser opens the sign-in page with a link token in its fragment
- **THEN** the page removes the token from the address bar and redeems nothing
- **AND** the page points to the code in that same email, which works in the window that asked for it, and offers the email form for a new one

#### Scenario: A signed-in browser opens an older link

- **WHEN** a browser with a valid session opens the sign-in page with a link token in its fragment
- **THEN** the page removes the token from the address bar and goes to Home

### Requirement: An email that no browser asked for keeps its invitation link

An email that no browser's start request asked for SHALL carry a link to the invitation page and no code: an operator, friend or covered invitation, a place-opened email, and a reminder for any of them. The invitation page SHALL redeem nothing until the person presses its button.

#### Scenario: An invitation that nobody asked to start

- **WHEN** an operator sends an invitation, or a waiting person's place opens
- **THEN** the email carries a link to the invitation page and no code
- **AND** opening the link redeems nothing until the person presses the page's button

#### Scenario: An email that no browser requested has no code

- **WHEN** the system sends a waitlist, place-opened, friend or covered invitation email, or a reminder for one
- **THEN** the email shows no code

### Requirement: A code email ends when its code does

A start or invitation-waiting email SHALL print the time its code stops working, in the recipient's zone or labelled UTC when the zone is unknown. The code stops working when the asking browser's challenge ends, 15 minutes after the request. The system SHALL retry a refused send only until then, and SHALL NOT send a code email with less than a minute of its code left, or one whose code a newer code for the same browser replaced.

#### Scenario: The email prints the deadline

- **WHEN** the system sends a start or invitation-waiting email
- **THEN** its small print says that the code works once, until that time

#### Scenario: A code email still queued when its code ends

- **WHEN** the system claims a start or invitation-waiting email whose code stops working within a minute
- **THEN** the row is cancelled and no email is sent

### Requirement: An owner's sign-in code signs in only the window that asked

The system SHALL accept an owner's code only from the browser that holds the email's browser proof. A correct code SHALL sign in that browser, consume the token and resume that browser's live OAuth continuation. Nothing but the code signs in from a sign-in email.

#### Scenario: App window signs in with the code

- **WHEN** a person starts sign-in from an app's window and types the correct code from the email in that window
- **THEN** that window receives a session and continues to the waiting app's consent step
- **AND** the code no longer works

#### Scenario: Code from another browser is refused

- **WHEN** a correct code is submitted from a browser that lacks the email's browser proof
- **THEN** the system refuses it without consuming the token

#### Scenario: A used or superseded code is refused

- **WHEN** the code was used, or a newer sign-in email to the same browser superseded it
- **THEN** its code is refused

#### Scenario: Token safeguards remain in force

- **WHEN** the code's token is expired, revoked, consumed, superseded, undelivered or bound to an unavailable or different tenant
- **THEN** the code cannot sign in
- **AND** concurrent correct attempts create at most one session

#### Scenario: A start receipt reaches the authentication boundary

- **WHEN** a caller presents the start request's receipt instead of a code
- **THEN** the system creates no session

#### Scenario: The app's authorization expired

- **WHEN** a correct code arrives with a form nonce whose authorization has expired
- **THEN** the browser is signed in and sent to the expired-request page, which tells the person to start again from the app

### Requirement: An owner's code tries and failures are bounded

The system SHALL count each try before comparing it and MUST refuse a token's code after five tries. A miss from a browser with a valid device cookie for the account SHALL take one unit only from that browser's own budget (20 a day) while it has room. A miss from any other browser SHALL take one unit from the account's budget (20 a day) and the network address's budget (50 an hour). While a budget is spent the system MUST refuse the codes it covers.

#### Scenario: Parallel guesses are capped

- **WHEN** many wrong codes for one token arrive at the same time
- **THEN** at most five are compared
- **AND** the token's code is refused afterwards even when correct

#### Scenario: A stranger cannot lock out a known browser

- **WHEN** strangers have spent the account's daily budget and the network address's hourly budget
- **THEN** a correct code from a browser with a valid device cookie for the account is accepted
- **AND** a wrong code from that browser takes nothing from the account's or the network address's budget

#### Scenario: Spent account budget refuses unknown browsers

- **WHEN** an account's daily budget is spent
- **THEN** a correct code for that account from a browser without a valid device cookie for it is refused, from a new sign-in email too
- **AND** browsers already signed in and connected apps keep working

#### Scenario: A known browser that spent its own budget

- **WHEN** a browser with a valid device cookie has spent its own daily budget
- **THEN** its tries count as an unknown browser's

#### Scenario: A spent network address

- **WHEN** a network address has failed 50 codes from unknown browsers in an hour
- **THEN** a code from an unknown browser at that address is refused, and the same code from another network address is accepted

#### Scenario: A typo keeps the remaining tries

- **WHEN** a wrong code is refused
- **THEN** the browser keeps its browser proof, so a corrected code still completes in that browser

### Requirement: A browser that signed in is known to the account

Each sign-in SHALL set a signed, HTTP-only, same-site device cookie bound to the account, renewed at every sign-in and valid for 400 days, and sign-out SHALL clear it. The cookie SHALL sign nobody in. A missing, invalid, expired or other account's device cookie MUST behave exactly as no cookie, so the code and start routes answer a browser without a valid cookie exactly as before.

#### Scenario: A forged cookie

- **WHEN** a browser sends a device cookie whose signature does not match the account
- **THEN** its tries and its start requests count as an unknown browser's

#### Scenario: Sign-out forgets the browser

- **WHEN** a person signs out
- **THEN** the browser counts as unknown until its next sign-in

### Requirement: A start request spares other browsers

A new sign-in code SHALL replace only the earlier codes of the same browser, named by its browser key or as the same known browser. A start request from a browser that holds a valid device cookie for the address's account SHALL draw that browser's own start budget (5 an hour) in place of the address's.

#### Scenario: A stranger asks for the owner's address

- **WHEN** a stranger's browser asks for a sign-in code for an owner's address, any number of times
- **THEN** the owner's live code in any other browser still works

#### Scenario: A stranger spends the address's start budget

- **WHEN** a stranger has spent the address's hourly start budget
- **THEN** a browser with a valid device cookie for the account still gets a new code

### Requirement: The operator can lift spent sign-in budgets

The system SHALL let the operator, and nobody else, clear every budget that can hold one person's sign-in shut: the account's and the email address's failure budgets, the address's start budget, and the network address's failure and start budgets when the operator names it. Clearing SHALL sign nobody in, and its answer SHALL name the budgets that had reached their limit. After refusals of codes from two emails, the code step SHALL name support, for every address alike.

#### Scenario: An owner locked out by a stranger

- **WHEN** the operator clears the budgets for an owner's email address and network address after the account's, the network address's and the owner's own browser's budgets were spent
- **THEN** the owner's next correct code from that browser signs them in
- **AND** the answer names the spent budgets

#### Scenario: Nothing was spent

- **WHEN** the operator clears the budgets after only the person's own request and one miss
- **THEN** the answer names no budget

#### Scenario: The code step names support

- **WHEN** the server refused codes from two of this tab's emails
- **THEN** the code step adds a line that links to support

### Requirement: A new person's code admits the invitation in the window that asked

Each start request that a start or invitation-waiting email answers SHALL get a code from a credential of its own, bound to the browser that asked and ending with that browser's challenge; the invitation's own token SHALL NOT change. The start and invitation codes SHALL derive under a label of their own. A correct code SHALL admit the invitation in the browser that asked, including a live OAuth continuation.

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
- **THEN** the system refuses it without counting a try against the code

#### Scenario: Another purpose's code is refused

- **WHEN** a code is submitted under the other purpose's label, a start code as an invitation code or the reverse
- **THEN** the system refuses it

#### Scenario: A stranger's request leaves the invitation link working

- **WHEN** a stranger submits an invited address from their own browser
- **THEN** the invited address gets a code that only the stranger's browser can use
- **AND** the link in the operator's invitation email still opens the invitation

#### Scenario: The app's request is gone

- **WHEN** a correct code arrives with a form nonce whose app request expired
- **THEN** the invitation is admitted, the browser is signed in and the person goes to the expired-request page

#### Scenario: A window has no app request

- **WHEN** a correct code arrives with no form nonce
- **THEN** the invitation is admitted with the monthly update email off

### Requirement: A new person's code tries and failures are bounded

The system SHALL count each try of a new person's code before comparing it, and MUST refuse a code after five tries. A miss SHALL take one unit from the email address's budget (20 a day) and the network address's budget (50 an hour). While a budget is spent the system MUST refuse the codes it covers.

#### Scenario: Parallel guesses at a new person's code are capped

- **WHEN** 20 wrong codes for one code arrive at the same time
- **THEN** at most five are compared
- **AND** the code is refused afterwards even when correct

#### Scenario: Spent email budget refuses every code for that address

- **WHEN** an email address's daily budget is spent
- **THEN** a correct code for that email address is refused, from a new start email too

#### Scenario: A guesser spreads tries over many email addresses

- **WHEN** one network address has failed 50 codes in an hour, whichever email addresses they were for
- **THEN** a code's later tries from that network address are refused
- **AND** the same code from another network address is accepted

#### Scenario: A right code costs nothing

- **WHEN** a correct code is accepted
- **THEN** no budget changes

#### Scenario: A repeat request keeps the spent tries

- **WHEN** a repeat request for the same email address lets a new browser use the window's code
- **THEN** the new browser's tries start at the count the code already spent
- **AND** the browser that asked first can still use the code

#### Scenario: A later window's request gets a new code

- **WHEN** a request in a later window gets a new code for the invitation
- **THEN** the new code has all its tries, and the invitation's token is unchanged

### Requirement: The code step signs in on the sixth digit

The step that waits for the email SHALL draw six slots over one native text input named "Sign-in code", with `autocomplete="one-time-code"` and `inputmode="numeric"`. The input SHALL take the focus when the step opens, keep digits only, and send the code when it holds six. A tab that asked for an email whose code can still work SHALL open on this step again after a reload, with the address and the tries already spent.

#### Scenario: A pasted code with a space

- **WHEN** the person pastes "418 290" into the field
- **THEN** the six digits fill the slots and the step sends "418290" at once

#### Scenario: A wrong code

- **WHEN** the server refuses a code
- **THEN** the slots clear, the field keeps the focus, and one line says that the code did not work and offers a new one
- **AND** the screen reader hears that line as the field's description

#### Scenario: A reload while the code works

- **WHEN** the tab reloads before the code's time has passed
- **THEN** the code step opens again with the address it was sent to and the tries already spent

#### Scenario: Waiting for the email

- **WHEN** the step waits for a code
- **THEN** one line under the field says to look in spam if nothing has come after a minute

#### Scenario: The step opens before the email is sent

- **WHEN** a person submits a valid address
- **THEN** the step opens at once and says that it sends, until the server has answered
- **AND** a code typed meanwhile is sent once the server has accepted the request

#### Scenario: Nothing was sent

- **WHEN** the step has just opened with the press, and the bot check fails, the server refuses the address, a limit refuses the request or the server cannot be reached
- **THEN** the step gives way to the one for that outcome, with the address kept
- **AND** no line has said that an email was sent

#### Scenario: The bot check fails after "Send again"

- **WHEN** the person asks for a new email from the code step and the bot check fails
- **THEN** the step stays open and says that no email was sent

#### Scenario: Reduced motion

- **WHEN** the person's system asks for reduced motion
- **THEN** the caret does not blink, the slots do not pulse while checking, and a refused code does not shake

### Requirement: The code step is true for every outcome

The step SHALL be the same for every address and SHALL claim nothing that only some outcomes make true: its heading asks the person to check their email, and its lines say where the email goes and where to look for it.

#### Scenario: An address on the waitlist

- **WHEN** a new address under waitlist admission reaches the step
- **THEN** no heading or line on the step says that its email carries a code

### Requirement: The code step names an expired code and too many tries without the server

The server's refusal SHALL stay one answer for every cause. The page SHALL say that a code expired once the browser proof's lifetime has passed since its own request, and that there were too many tries after the server refused five of its own tries for one email. In both cases the step SHALL take the field away, "Send again" SHALL become the step's main action and SHALL take the focus.

#### Scenario: The fifth refusal

- **WHEN** the server refuses the fifth code of one email
- **THEN** the field goes away, one line says there were too many tries, and "Send again" becomes the step's main action and takes the focus

#### Scenario: An expired code

- **WHEN** the browser proof's lifetime has passed since the request, including in a tab that slept in the background
- **THEN** the page sends no code, the field goes away, one line says the code expired, and "Send again" becomes the step's main action and takes the focus

## MODIFIED Requirements

### Requirement: A person's start links share one place

When the system reissues a start link for the same person, it SHALL keep the original expiry and SHALL leave earlier unconsumed links valid until they expire. Redeeming one start link SHALL revoke the person's other links.

#### Scenario: Person with a live start link asks again

- **WHEN** a person who holds a live start link submits the start form again
- **THEN** the system issues a fresh start link with the same expiry and emails a code for it to the browser that asked, and the earlier unconsumed links stay valid until they expire
- **AND** no one else can cancel or move that person's place

#### Scenario: One start link is redeemed

- **WHEN** a person redeems one of several start links issued to them
- **THEN** the system revokes the others

### Requirement: Invitation and hold emails are sent once

Every Exomem email SHALL go through the email outbox. The system MUST enqueue each email in the same transaction as the fact that causes it, under a unique dedupe key. Delivery SHALL be at least once under a lease. The system SHALL retry every email until its own expiry, except that a waitlist confirmation the provider refuses as invalid SHALL fail at once while the person keeps their place. Start and lifecycle emails SHALL be claimed before waitlist confirmations. Each kind MUST re-check its precondition when claimed and cancel if it no longer holds. Each time limit SHALL render at send time in the recipient's zone, or labelled UTC when the zone is unknown.

#### Scenario: The same fact is recorded twice

- **WHEN** a retry records the same causing fact twice
- **THEN** one outbox row and one email exist for that dedupe key

#### Scenario: Email provider is down for hours

- **WHEN** the email provider fails and recovers before the start email's code stops working
- **THEN** the system delivers the start email and the person keeps their place
- **AND** once the code stops working the system stops retrying, the start email fails and the place returns

#### Scenario: Provider refuses a waitlist confirmation

- **WHEN** the email provider refuses a waitlist confirmation as invalid
- **THEN** the row fails at once, the system does not retry it, and the person keeps their place

#### Scenario: Provider refuses a start email

- **WHEN** the email provider refuses a start email as invalid
- **THEN** the system retries it until its code stops working and the person keeps their place meanwhile

#### Scenario: Precondition no longer holds

- **WHEN** the system claims a reminder after the person has already used the invitation
- **THEN** the row becomes cancelled and no email is sent

#### Scenario: Invitee reminder

- **WHEN** an operator issues a friend invitation that lasts longer than three days
- **THEN** the system queues a reminder for three days before the invitation expires, with the token encrypted in the payload
- **AND** it sends the reminder only while the invitation is still usable

#### Scenario: Inviter notices

- **WHEN** a friend invitation that has an inviter email is used
- **THEN** the system queues "used" to the inviter inside the consuming transaction
- **AND** when the invitation expires unused, the system sends "ended unused" to the inviter

#### Scenario: Hold reminder

- **WHEN** a person who has not paid redeems an invitation and the system stops the cell
- **THEN** the system queues the hold reminder for five days after that cell's creation
- **AND** it cancels the reminder if the cell no longer stops or the tenant has paid
- **AND** it names the inviter from the invitation when it sends the reminder, so a name that the inviter's account deletion removed is never sent

#### Scenario: Recipient's account has a time zone

- **WHEN** the system sends an invitation email or an inviter notice to an address whose Exomem account has a stored time zone
- **THEN** the email shows its dates in that time zone, read when the email is sent

#### Scenario: Recipient time zone is unknown

- **WHEN** the system renders a time limit for a recipient with no stored time zone
- **THEN** the time shows in UTC with the label

## REMOVED Requirements

### Requirement: Existing users can request a non-enumerating sign-in link

**Reason**: Sign-in emails carry a code and no link. The requirement returns as "Existing users can request a non-enumerating sign-in code", "The start answer is the same for every address" and "Every accepted start request ends with an outcome email". Every scenario of the versions in `launch-exomem-cloud-web` and `end-silent-sign-in` is kept with the link replaced by the code. A rate-limited request now names the limit that refused it, as `end-silent-sign-in` already requires.

**Migration**: None for callers. The start route's request and answer are unchanged.

### Requirement: Sign-in links can complete in another browser

**Reason**: Sign-in emails carry no link, so nothing completes in another browser. This is a loss: a person who opens the email in another browser must ask for a new code there. The token safeguards it listed are kept in "An owner's sign-in code signs in only the window that asked".

**Migration**: Links in sign-in emails sent before the change expired 15 minutes after their request. The sign-in page redeems none of them and points to the code in the same email.

### Requirement: A sign-in code finishes sign-in in the requesting window

**Reason**: The code and a link were one credential; now the code is the only form. The requirement returns as "An owner's sign-in code signs in only the window that asked", without the link.

**Migration**: None. The code route's request and answer are unchanged.

### Requirement: Sign-in code tries are bounded

**Reason**: A spent budget used to leave the link working. That fallback is gone. The requirement returns as "An owner's code tries and failures are bounded", where a browser with a valid device cookie spends only its own budget, so a stranger cannot lock it out, and "The operator can lift spent sign-in budgets". This is a loss for every browser without a valid device cookie for the account: while a stranger holds the account's budget spent, it needs the operator's unlock or the next day.

**Migration**: None. The five-try cap, the daily account budget and the hourly network budget are unchanged. Browsers that signed in before this change get their device cookie at their next sign-in.

### Requirement: A new person's start and invitation emails carry a sign-in code

**Reason**: Added by change `ready-every-assistant` while the emails also carried a link, and with a start request that replaced the invitation's token. It returns as "A new person's code admits the invitation in the window that asked", "Sign-in emails carry a code and no link" and "An email that no browser asked for keeps its invitation link", with the scenario "An email that no browser requested has no code" kept.

**Migration**: None.

### Requirement: New-person code tries are bounded

**Reason**: Added by change `ready-every-assistant` with the link as the way in while a budget is spent. It returns as "A new person's code tries and failures are bounded" and "The operator can lift spent sign-in budgets". This is a loss: while a stranger holds the email address's budget spent, the new person needs the operator's unlock or the next day.

**Migration**: None. The five-try cap, the daily email budget and the hourly network budget are unchanged.

### Requirement: Sign-in recovery cannot authenticate or enumerate accounts

**Reason**: Added by change `launch-exomem-cloud-web` for the recovery page of an expired or used link and its resend route, which this change removes. The start route still sets its receipt, for the browser limit only; the scenario that a receipt cannot sign in is kept in "An owner's sign-in code signs in only the window that asked".

**Migration**: None. A person whose code expired asks for a new one from the same step.

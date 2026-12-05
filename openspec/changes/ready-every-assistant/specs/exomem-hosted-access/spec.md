## ADDED Requirements

### Requirement: A new person's start and invitation emails carry a sign-in code

The start email and the invitation email that a start request sends SHALL carry a six-digit code derived from the link's token, under a label of its own for each purpose. The system SHALL accept the code only from the browser that requested the email, and a correct code SHALL do exactly what opening the link in that browser does, including a live OAuth continuation. Every other email SHALL carry no code. The waiting page SHALL show the sign-in code field on each step that waits for these emails.

#### Scenario: App window admits a new person with the code

- **WHEN** a new person starts from an app's window with an email address that has a live covered invitation, and types the correct code from the invitation email in that window
- **THEN** that window receives a session, the invitation is used, and the app that asked receives its authorization code
- **AND** the link in that email no longer works

#### Scenario: A paid invitation continues at checkout

- **WHEN** the correct code of a paid invitation is typed in a window that holds a live app request
- **THEN** the window receives a session and continues to the consent page without a grant
- **AND** the app's request stays open until the person completes checkout

#### Scenario: Code from another browser is refused

- **WHEN** a correct code is submitted from a browser that did not request the email
- **THEN** the system refuses it without counting a try against the link

#### Scenario: Another purpose's code is refused

- **WHEN** the code of a start email is submitted for the same link as an invitation email's code, or the reverse
- **THEN** the system refuses it

#### Scenario: An email that no browser requested has no code

- **WHEN** the system sends a waitlist, place-opened, friend or covered invitation email, or an invitation link whose row has no browser proof
- **THEN** the email shows no code

#### Scenario: The app's request is gone

- **WHEN** a correct code arrives with a form nonce whose app request expired
- **THEN** the invitation is admitted, the browser is signed in and the person goes to the expired-request page

#### Scenario: A window has no app request

- **WHEN** a correct code arrives with no form nonce
- **THEN** the invitation is admitted as its link admits it, with the monthly update email off

### Requirement: New-person code tries are bounded

The system SHALL count each try of a new person's code before comparing it, and MUST refuse a link's code after five tries. A failed code SHALL draw on a daily budget of 20 per email address and an hourly budget of 50 per network address. While either is spent, the system MUST refuse codes from it, and the link SHALL remain usable. A new link restarts the count. A repeat request moves the browser binding and keeps the spent tries.

#### Scenario: Parallel guesses are capped

- **WHEN** 20 wrong codes for one link arrive at the same time
- **THEN** at most five are compared
- **AND** the link's code is refused afterwards even when correct

#### Scenario: Spent email budget leaves the link working

- **WHEN** an email address's daily code failure budget is spent
- **THEN** a correct code for that email address is refused
- **AND** a valid link for that email address still admits the invitation

#### Scenario: A guesser spreads tries over many email addresses

- **WHEN** one network address has failed 50 codes in an hour, whichever email addresses they were for
- **THEN** a correct code from that network address is refused
- **AND** the same code from another network address is accepted

#### Scenario: A right code costs nothing

- **WHEN** a correct code is accepted
- **THEN** neither the email address's budget nor the network address's budget changes

#### Scenario: A repeat request keeps the spent tries

- **WHEN** a repeat request for the same email address moves the browser binding inside the reply window
- **THEN** the new browser's code tries start at the count the link already spent

#### Scenario: A new link restarts the count

- **WHEN** a new link replaces the invitation's earlier link
- **THEN** the count starts again, and the earlier link's code is refused

## MODIFIED Requirements

### Requirement: Sign-in code tries are bounded

The system SHALL count each code try before comparing it and MUST refuse a token's code after five tries. A failed code SHALL draw on a daily failure budget per account and an hourly failure budget of 50 per network address. While either is spent, the system MUST refuse codes from it, and the link SHALL remain usable.

#### Scenario: Parallel guesses are capped

- **WHEN** many wrong codes for one token arrive at the same time
- **THEN** at most five are compared
- **AND** the token's code is refused afterwards even when correct

#### Scenario: Spent budget leaves the link working

- **WHEN** an account's daily code failure budget is spent
- **THEN** a correct code for that account is refused
- **AND** a valid link for that account still completes sign-in

#### Scenario: Spent network budget leaves the link working

- **WHEN** a network address has failed 50 codes in an hour
- **THEN** a correct code from it is refused
- **AND** a valid link still completes sign-in

#### Scenario: A typo keeps the remaining tries

- **WHEN** a wrong code is refused
- **THEN** the browser keeps its browser proof, so a corrected code or the link still completes in that browser

### Requirement: Sign-in code refusals reveal nothing

Every sign-in code refusal MUST have the same status, body and minimum duration, so that it reveals neither whether an account or invitation exists nor the state of its token. This covers an owner's code and a new person's code alike.

#### Scenario: Refusals look alike

- **WHEN** a code is refused because the browser proof is missing, the format is wrong, the code is wrong, the token is spent or the budget is spent
- **THEN** each refusal returns the same status and body after the same minimum duration

#### Scenario: A new person's refusals look like an owner's

- **WHEN** a code is refused because the browser holds no live invitation, the invitation is used or revoked, or the email address's or network address's budget is spent
- **THEN** the refusal has the same status, body and minimum duration as an owner's refusal

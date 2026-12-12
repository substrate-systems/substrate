## ADDED Requirements

### Requirement: A sign-in code finishes sign-in in the requesting window

Every owner sign-in email SHALL carry a six-digit code derived from its link token, so that the link and the code are one single-use credential. The system SHALL accept the code only from the browser that holds the email's browser proof. A correct code SHALL sign in that browser under the link's safeguards and SHALL resume that browser's live OAuth continuation as the link does.

#### Scenario: App window signs in with the code

- **WHEN** a person starts sign-in from an app's window and types the correct code from the email in that window
- **THEN** that window receives a session and continues to the waiting app's consent step
- **AND** the link in that email no longer works

#### Scenario: Code from another browser is refused

- **WHEN** a correct code is submitted from a browser that lacks the email's browser proof
- **THEN** the system refuses it without consuming the token

#### Scenario: A used or superseded credential refuses both forms

- **WHEN** the link was used, or a newer sign-in email superseded it
- **THEN** its code is refused

#### Scenario: The app's authorization expired

- **WHEN** a correct code arrives with a form nonce whose authorization has expired
- **THEN** the browser is signed in and sent to the expired-request page, which tells the person to start again from the app

### Requirement: Sign-in code tries are bounded

The system SHALL count each code try before comparing it and MUST refuse a token's code after five tries. Each failed code SHALL draw on a daily failure budget per account. While that budget is spent, the system MUST refuse codes for that account, and the link SHALL remain usable.

#### Scenario: Parallel guesses are capped

- **WHEN** many wrong codes for one token arrive at the same time
- **THEN** at most five are compared
- **AND** the token's code is refused afterwards even when correct

#### Scenario: Spent budget leaves the link working

- **WHEN** an account's daily code failure budget is spent
- **THEN** a correct code for that account is refused
- **AND** a valid link for that account still completes sign-in

#### Scenario: A typo keeps the remaining tries

- **WHEN** a wrong code is refused
- **THEN** the browser keeps its browser proof, so a corrected code or the link still completes in that browser

### Requirement: Sign-in code refusals reveal nothing

Every sign-in code refusal MUST have the same status, body and minimum duration, so that it reveals neither whether an account exists nor the state of its token.

#### Scenario: Refusals look alike

- **WHEN** a code is refused because the browser proof is missing, the format is wrong, the code is wrong, the token is spent or the budget is spent
- **THEN** each refusal returns the same status and body after the same minimum duration

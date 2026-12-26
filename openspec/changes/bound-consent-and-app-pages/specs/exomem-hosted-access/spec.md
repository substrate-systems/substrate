## ADDED Requirements

### Requirement: The owner's browser session issues an access-log code

The service SHALL issue an access-log code only to the owner's signed-in browser session. A request that carries an app's token SHALL be refused with an error that names the access log page, and SHALL write no code.

#### Scenario: The owner makes a code

- **WHEN** the owner asks for a code on the access log page while signed in
- **THEN** the service returns a code that opens the log until it expires

#### Scenario: A connected app asks for a code

- **WHEN** a request to issue a code carries a connected app's token
- **THEN** the service answers 403 `ACCESS_LOG_BROWSER_REQUIRED` and writes no code

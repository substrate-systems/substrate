## ADDED Requirements

### Requirement: A new access-log code replaces the earlier ones

When the service issues an access-log code, it SHALL end every earlier code for the same server's log in the same transaction. It SHALL NOT end a code for the log of another server of the account. A log session that an ended code opened SHALL stop working. The page that makes the code SHALL say that a new code replaces any earlier one for this log.

#### Scenario: The owner makes a second code

- **WHEN** the owner makes a new code after they saved an earlier one
- **THEN** the new code opens the log and the earlier one does not
- **AND** a log session that the earlier code opened is refused

#### Scenario: Two codes are made at once

- **WHEN** two requests of one owner make a code at the same time
- **THEN** exactly one of the two codes stays valid

#### Scenario: The owner's browser still holds an ended log session

- **WHEN** a signed-in owner reads their log in a browser that holds the cookie of an ended log session
- **THEN** the service reads the log through the owner's own session

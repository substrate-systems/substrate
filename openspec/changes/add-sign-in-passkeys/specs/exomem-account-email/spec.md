## MODIFIED Requirements

### Requirement: Account email changes preserve Exomem identity

An authenticated owner SHALL be able to change the Exomem account email without changing notes, tenant identifiers, active sessions or connected apps. A request SHALL need a passkey or authenticator-app check in that session within 15 minutes; without either factor, a fresh code from the current address, which the session's own sign-in SHALL NOT replace.
The change MUST NOT alter another product's sign-in identity. Reviewer accounts MUST NOT change their assigned address.

#### Scenario: Owner confirms a new address

- **WHEN** an owner requests a change and confirms the new address before expiry
- **THEN** future Exomem sign-in codes go to the new address
- **AND** existing sessions, grants, notes and identifiers remain valid
- **AND** the previous address cannot authenticate the previous Exomem account

#### Scenario: An owner with a factor requests a change

- **WHEN** an owner whose account holds a passkey or an authenticator app requests a change without a factor check in the last 15 minutes
- **THEN** the system asks for the passkey or the authenticator app before it sends the confirmation
- **AND** a missed authenticator-app code takes only that session's budget, not the account's

#### Scenario: An owner without a factor requests a change

- **WHEN** an owner whose account holds no passkey and no authenticator app requests a change
- **THEN** the system sends a code to the current address and sends the confirmation to the new address only after the code
- **AND** a sign-in with the emailed code minutes earlier does not replace that code

#### Scenario: The owner no longer reads the current address

- **WHEN** an owner without a factor who can no longer read the current address requests a change
- **THEN** the address does not change, and the system says that the change needs the code sent to the current address

#### Scenario: A stolen session starts a change

- **WHEN** someone with a stolen session of an account without a factor requests a change
- **THEN** a code goes to the current address, and nothing changes without it

#### Scenario: Another product uses the previous address

- **WHEN** the owner changes the Exomem email
- **THEN** that product retains its existing sign-in address and credentials

#### Scenario: Owner deletes Exomem

- **WHEN** the verified deletion workflow finishes scrubbing the account
- **THEN** its Exomem identity retains only its identifier and dates as a deleted tombstone
- **AND** its email and verification time are cleared while the shared-product identity remains unchanged
- **AND** its passkeys, authenticator app, code keys, pending second steps, recovery sessions and email checks are deleted

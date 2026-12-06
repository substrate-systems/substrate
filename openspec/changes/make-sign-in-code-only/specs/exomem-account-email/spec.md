## MODIFIED Requirements

### Requirement: Account email changes preserve Exomem identity

An authenticated owner SHALL be able to change the Exomem account email without changing notes, tenant identifiers, active sessions or connected apps.
The change MUST NOT alter another product's sign-in identity. Reviewer accounts MUST NOT change their assigned address.

#### Scenario: Owner confirms a new address

- **WHEN** an owner requests a change and confirms the new address before expiry
- **THEN** future Exomem sign-in codes go to the new address
- **AND** existing sessions, grants, notes and identifiers remain valid
- **AND** the previous address cannot authenticate the previous Exomem account

#### Scenario: Another product uses the previous address

- **WHEN** the owner changes the Exomem email
- **THEN** that product retains its existing sign-in address and credentials

#### Scenario: Owner deletes Exomem

- **WHEN** the verified deletion workflow finishes scrubbing the account
- **THEN** its Exomem identity retains only its identifier and dates as a deleted tombstone
- **AND** its email and verification time are cleared while the shared-product identity remains unchanged

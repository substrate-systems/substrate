# Evermatter Cloud Home

## MODIFIED Requirements

### Requirement: Portability and account controls are understandable and safe

Home SHALL provide status, billing, sign-out, and product-scoped deletion. It SHALL offer supported export where disclosure is permitted and a one-action objection for open assisted deletion. Home MUST offer only controls the account can use. Owner-initiated deletion MUST use fresh single-use confirmation and distinguish queued work from completed destruction.

#### Scenario: Home offers no control that cannot reach the tenant's cell

- **WHEN** a ready Cloud tenant opens Home and uses every control on it
- **THEN** no request goes to a route that reaches only Hosted cells

#### Scenario: Owner requests export

- **WHEN** disclosure is permitted and an owner requests a portable export
- **THEN** Home offers the existing export with its usual owner and Tenant Lock checks
- **AND** Home suppresses export when an active case bars it

#### Scenario: Owner starts deletion

- **WHEN** an owner initiates deletion
- **THEN** Home explains that Exomem data will be removed while unrelated products remain, sends a fresh confirmation, and does not delete on the first click

#### Scenario: Deletion is still destroying storage

- **WHEN** the cell is sealed but external destruction is pending
- **THEN** Home says deletion is in progress and offers no capture/recall surface

#### Scenario: An assisted deletion is awaiting commitment

- **WHEN** the owner opens Home before commitment
- **THEN** Home shows the pending request and offers one action to end it

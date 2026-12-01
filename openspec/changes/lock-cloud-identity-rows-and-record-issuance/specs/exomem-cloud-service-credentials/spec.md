## ADDED Requirements

### Requirement: A service credential row is unchangeable and its creation is recorded

The database SHALL refuse every change to a service credential's tenant, principal, secret digest or creating principal, and every delete of a service credential. Its revocation time and its revoking principal SHALL change only from empty to a value. Each refusal SHALL hold for every role except the schema owner, whatever rights that role holds. Every service credential insert SHALL write an issuance record in the issuance log.

#### Scenario: A service credential is re-pointed

- **WHEN** a statement changes a service credential's tenant, principal, secret digest or creating principal
- **THEN** the database refuses the statement and the row is unchanged

#### Scenario: A revoked service credential is revived

- **WHEN** a statement clears or changes a revocation time or a revoking principal that is already set
- **THEN** the database refuses the statement

#### Scenario: The web app's role deletes a service credential

- **WHEN** the web app's role deletes a service credential row or truncates the table
- **THEN** the database refuses the statement

#### Scenario: The web app's role holds wider rights than the grants script gives

- **WHEN** an earlier grants script has given the web app's role update and delete on every table
- **THEN** the database still refuses each change and each delete above

#### Scenario: The operator issues and revokes a service credential

- **WHEN** the operator issues a service credential and later revokes it through the operator API
- **THEN** both requests succeed as before
- **AND** the web app's role may update only the revocation time and the revoking principal's digest

#### Scenario: A service credential row is inserted

- **WHEN** any role inserts a service credential row
- **THEN** the issuance log gains one record that names the row and its tenant
- **AND** the record holds neither the principal nor the secret digest

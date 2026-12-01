## ADDED Requirements

### Requirement: A service credential row is unchangeable and its creation is recorded

This requirement binds every role except the schema owner. The database SHALL refuse every change to a service credential's tenant, principal, secret digest or creating principal, and every delete of a service credential. Its revocation time and its revoking principal SHALL change only from empty to a value. Each refusal SHALL hold whatever select, insert, update, delete and truncate rights the role holds. Every service credential insert SHALL write an issuance record in the issuance log.

#### Scenario: A service credential is re-pointed

- **WHEN** the web app's role changes a service credential's tenant, principal, secret digest or creating principal
- **THEN** the database refuses the statement and the row is unchanged

#### Scenario: A revoked service credential is revived

- **WHEN** the web app's role clears or changes a revocation time or a revoking principal that is already set
- **THEN** the database refuses the statement

#### Scenario: The web app's role deletes a service credential

- **WHEN** the web app's role deletes a service credential row, or truncates the table directly or through a cascade
- **THEN** the database refuses the statement

#### Scenario: The web app's role holds wider rights than the grants script gives

- **WHEN** the web app's role holds select, insert, update, delete and truncate on every table in the schema
- **THEN** the database still refuses each change and each delete above

#### Scenario: The operator issues and revokes a service credential

- **WHEN** the operator issues a service credential and later revokes it through the operator API
- **THEN** both requests succeed as before
- **AND** the web app's role may update only the revocation time and the revoking principal's digest

#### Scenario: A service credential row is inserted

- **WHEN** any role inserts a service credential row
- **THEN** the issuance log gains one record that names the row and its tenant
- **AND** the record holds neither the principal nor the secret digest

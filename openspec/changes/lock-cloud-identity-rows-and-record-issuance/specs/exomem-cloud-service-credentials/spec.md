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

### Requirement: Deleting a tenant's cell revokes its service credentials

The transaction that sets a tenant's Cloud cell to deleted SHALL revoke every service credential of that tenant that is not yet revoked. The revocation time SHALL come from the database clock, and the revoking principal SHALL stay empty. A second run SHALL change nothing, and no other tenant's credential SHALL change. The credential's issuance record SHALL then end, so the prune routine deletes it 90 days later.

#### Scenario: An account's deletion finishes

- **WHEN** an owner confirms the account's deletion and the finish scrubs the tenant
- **THEN** each of the tenant's service credentials is revoked, with the database clock's time and no revoking principal
- **AND** each credential's issuance record has an end
- **AND** another tenant's service credential stays live and its record stays open

#### Scenario: The deletion runs again

- **WHEN** the revocation runs again for a tenant whose credentials are already revoked
- **THEN** no revocation time changes

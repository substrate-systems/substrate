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

### Requirement: Ending a tenant's last cell that is not deleted revokes its service credentials

When a tenant's last non-deleted cell ends, a database trigger SHALL revoke the tenant's unrevoked service credentials, at the database clock's time with no revoking principal. The migration SHALL do the same for each tenant with only deleted cells. No other tenant's credential SHALL change, and each revoked credential's issuance record SHALL end. When a credential is inserted, a second trigger SHALL lock the tenant's non-deleted cells, and refuse the credential when there is none.

#### Scenario: A transaction with a fixed snapshot deletes a cell

- **WHEN** a transaction running outside read committed tries to delete a live cell or set it to deleted
- **THEN** the database refuses the deletion and the cell and its credentials keep their state

#### Scenario: An account's deletion finishes

- **WHEN** an owner confirms the account's deletion and the finish scrubs the tenant
- **THEN** each of the tenant's service credentials is revoked, with the database clock's time and no revoking principal
- **AND** each credential's issuance record has an end
- **AND** another tenant's service credential stays live and its record stays open

#### Scenario: A release that does not revoke the credentials deletes the cell

- **WHEN** the web app's role sets a tenant's only cell that is not deleted to deleted, by any statement
- **THEN** each of the tenant's unrevoked service credentials is revoked, with the database clock's time and no revoking principal

#### Scenario: A re-key's cutover deletes the old cell

- **WHEN** a re-key holds the tenant's old cell and its new cell, and the web app's role sets the new cell to running and the old cell to deleted
- **THEN** the tenant's service credentials stay live and their issuance records stay open
- **AND** when the web app's role then sets the new cell to deleted, each credential is revoked and its record has an end

#### Scenario: The cell is deleted again

- **WHEN** the web app's role sets a cell that is already deleted to deleted again
- **THEN** no revocation time changes

#### Scenario: A credential is inserted for a tenant whose only cell is deleted

- **WHEN** a service credential is inserted for a tenant that has no cell other than deleted ones
- **THEN** the insert is refused and no credential row is stored
- **AND** the service credential request answers `SERVICE_CREDENTIAL_TENANT_INELIGIBLE`

#### Scenario: A deletion starts while a credential insert is open

- **WHEN** a transaction has inserted a service credential and another transaction sets the tenant's cell to deleted before the first commits
- **THEN** the deletion waits for the insert to commit
- **AND** the credential is then revoked with the database clock's time and its record has an end

#### Scenario: A credential insert waits for a deletion

- **WHEN** a service credential insert waits for a transaction that sets the tenant's cell to deleted, and that transaction commits
- **THEN** the insert is refused and no credential row is stored

#### Scenario: A tenant that an earlier release deleted

- **WHEN** the migration runs and a tenant has no cell other than deleted ones
- **THEN** each of its unrevoked service credentials is revoked, with the migration's time and no revoking principal
- **AND** the credentials of a tenant that has a live cell stay live

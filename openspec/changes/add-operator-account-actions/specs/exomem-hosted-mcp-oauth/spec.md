# Evermatter Cloud MCP OAuth

## MODIFIED Requirements

### Requirement: Revocation Suspension And Deletion Fail Closed

Token use and refresh SHALL enforce the current grant, token family, account block and tenant state. Revoking a family SHALL end its access and refresh tokens. Revoking an account SHALL block it and end all its families. Deleting a tenant's cell SHALL revoke the tenant's grants, families and access tokens in the same transaction. An account stop or stopped cell SHALL deny new serving without falling back to another tenant.

#### Scenario: Client authorization is revoked

- **WHEN** the owner disconnects an app, the client revokes its own token, or an operator revokes the family
- **THEN** its current access token and every refresh descendant fail on subsequent use
- **AND** no call reaches the cell

#### Scenario: Tenant is suspended

- **WHEN** a manual suspension or a revoked complimentary entitlement denies the tenant
- **THEN** the gateway answers `503` `CELL_NOT_READY` without contacting any cell
- **AND** the cell becomes `stopped` unless it is the marked re-key source, which stays `read_only` behind the account fence

#### Scenario: Tenant is deleted

- **WHEN** the tenant enters deletion or its cell row is deleted
- **THEN** token use and refresh fail for that tenant
- **AND** no previous, default, or neighboring tenant is selected

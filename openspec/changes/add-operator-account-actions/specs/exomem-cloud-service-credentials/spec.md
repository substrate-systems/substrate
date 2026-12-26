# Evermatter Cloud service credentials

## MODIFIED Requirements

### Requirement: The Cloud gateway forwards authenticated cell discovery

The Cloud gateway SHALL answer `GET /.well-known/exomem-cell` for a caller authenticated with an access token or a service credential. It SHALL return the bytes that the caller's cell serves at that path unchanged, with `private, no-store`. While an account stop is active it SHALL answer an authenticated caller with `503` `CELL_NOT_READY` and contact no cell. It SHALL answer an unauthenticated request with 401 and contact no cell.

#### Scenario: A product reads its cell's identity

- **WHEN** a product requests the discovery path with a live service credential
- **THEN** the gateway returns the discovery document of the credential's tenant's cell, byte for byte

#### Scenario: Unauthenticated discovery reaches no cell

- **WHEN** a request for the discovery path carries no valid credential
- **THEN** the gateway answers 401 and contacts no cell

#### Scenario: Discovery during an account stop

- **WHEN** a caller with a live credential requests the discovery path while an account stop is active
- **THEN** the gateway answers `503` `CELL_NOT_READY` and contacts no cell
- **AND** a caller with an invalid credential still gets 401

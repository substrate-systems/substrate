## MODIFIED Requirements

### Requirement: The gateway tells a covered cell about a current notice

For each MCP request it forwards to a cell, the gateway SHALL set the `x-exomem-service-notice` header when a current notice covers that cell, or when the account's reset waits and an assistant's token made the request, and SHALL NOT set it otherwise. Maintenance is current while scheduled or active, an incident while active. The gateway SHALL send an active incident first, then a waiting reset, then active maintenance, then the earliest scheduled maintenance.

#### Scenario: Scheduled maintenance covers the cell

- **WHEN** a person's assistant calls a tool on a cell that scheduled maintenance covers
- **THEN** the forwarded request carries the notice header with state `scheduled` and the maintenance times

#### Scenario: Incident covers another cell

- **WHEN** an active incident names other cells only
- **THEN** a request to this cell carries no notice header

#### Scenario: A reset waits on the account

- **WHEN** a reset of the account waits and maintenance also covers the cell
- **THEN** the forwarded request carries the notice header with kind `account`, state `scheduled`, the reset's start as `starts_at` and its due time as `ends_at`

#### Scenario: An incident hides the account notice while it is active

- **WHEN** a reset of the account waits and an active incident covers the cell
- **THEN** the forwarded request carries the incident notice, and the `account` notice returns once the incident resolves

#### Scenario: A service credential during a reset

- **WHEN** a reset of the account waits and an operator-issued service credential makes the request
- **THEN** the forwarded request carries no `account` notice

#### Scenario: The reset was cancelled

- **WHEN** the account's waiting reset is cancelled
- **THEN** the next forwarded request carries no `account` notice

#### Scenario: No added round trip

- **WHEN** the gateway decides whether a reset waits
- **THEN** the token lookup's one statement returns it, by the resets table's partial index

#### Scenario: The reset is due

- **WHEN** the account's reset is due and not finished
- **THEN** the forwarded request carries the `account` notice with state `active` and `ends_at` the time the finish window closes

### Requirement: The notice header has one bounded shape

The header value SHALL be base64url-encoded UTF-8 JSON of at most 1,024 bytes. It SHALL carry `v` (1), `kind`, `state` (`scheduled` or `active`), `starts_at`, `ends_at` (null for an active incident) and `say`, text of at most 400 characters that begins "Tell the user once in this conversation: " and then gives the notice for the assistant to relay. The header MUST NOT carry memory content or account identifiers; an `account` notice carries only its reset's times.

#### Scenario: Long operator summary

- **WHEN** the composed `say` text would exceed 400 characters
- **THEN** the gateway shortens it to fit and the header stays within 1,024 bytes

#### Scenario: The account notice

- **WHEN** the gateway composes a notice for a waiting reset
- **THEN** its kind is `account`, and its `say` names the cancel page's public address and says that cancelling there with the authenticator app or a recovery code, or signing in on Home with a passkey, cancels it — before the due time or, once due, at once

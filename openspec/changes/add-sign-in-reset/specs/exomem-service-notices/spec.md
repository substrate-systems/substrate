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

- **WHEN** a reset of the account waits before its due time and maintenance also covers the cell
- **THEN** the forwarded request carries the notice header with kind `account`, state `scheduled`, the reset's start as `starts_at` and its due time as `ends_at`

#### Scenario: An incident hides the account notice while it is active

- **WHEN** a reset of the account waits and an active incident covers the cell
- **THEN** the forwarded request carries the incident notice, and the `account` notice returns once the incident resolves

#### Scenario: The operator-notice lookup fails during a reset

- **WHEN** a reset of the account waits and the operator-notice lookup errors
- **THEN** the forwarded request still carries the `account` notice — the account notice rides the token's own probe, so a lookup error never drops it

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

The header value SHALL be base64url-encoded UTF-8 JSON of at most 1,024 bytes. It SHALL carry `v` (1), `kind`, `state` (`scheduled` or `active`), `starts_at`, `ends_at` (null for an active incident) and `say`, text of at most 400 characters that begins "Tell the user once in this conversation: " and then gives the notice. An operator notice's header MUST NOT carry tenant data; an `account` notice's carries only its reset's times and the public cancel-page URL.

#### Scenario: Long operator summary

- **WHEN** the composed `say` text would exceed 400 characters
- **THEN** the gateway shortens it to fit and the header stays within 1,024 bytes

#### Scenario: The account notice

- **WHEN** the gateway composes a notice for a waiting reset
- **THEN** its kind is `account`, and its `say` leads with the cancel instruction — cancel at the public cancel-page address with two consecutive codes of the authenticator app or a recovery code, or sign in on Home with a passkey that signs in on its own — before the dates a clip could lose, and once due says it can be finished at any moment

### Requirement: The operator declares every service notice

The system SHALL record an operator-declared service notice only when the operator creates one through the authenticated admin route. An operator-declared notice SHALL be `maintenance` or `incident`, carry an operator summary of at most 280 characters, and cover either the whole fleet or a named set of existing cells. No alert, health proof or release step SHALL create an operator notice. The `account` kind is declared by "The gateway tells a covered cell about a current notice", not this one.

#### Scenario: Operator schedules fleet-wide maintenance

- **WHEN** the operator creates maintenance with a future start, a later end, a summary and no cells
- **THEN** the notice covers every cell

#### Scenario: Request without the operator token

- **WHEN** a request without a valid operator token calls the admin route
- **THEN** the system refuses it and records nothing

### Requirement: Notice changes reach the gateway quickly

A new, cancelled, ended or resolved operator notice SHALL reach every gateway instance within 30 seconds. The gateway MUST NOT query the database for operator notices on every request. The `account` notice rides the token lookup's existing single statement and adds no query.

#### Scenario: Notice ends

- **WHEN** maintenance ends or the operator resolves an incident
- **THEN** forwarded requests stop carrying that notice within 30 seconds

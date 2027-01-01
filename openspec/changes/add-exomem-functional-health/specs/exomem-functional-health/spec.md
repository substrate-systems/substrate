# Functional health

## Purpose

Publish recent evidence that control, transactional email and synthetic memory operations work without revealing account data or changing customer admission.

## ADDED Requirements

### Requirement: Public health reads recent functional evidence
Public GET readers SHALL return 200 with `{"ok":true}` only for the latest successful, fresh proof of their component. Missing, stale, failed, malformed or unreadable evidence SHALL return 503 with `{"ok":false}`. Reads SHALL finish within one second and SHALL perform no sends or mutations. Responses SHALL disable caching and reveal no account or synthetic content.

#### Scenario: A newer failure supersedes success
- **WHEN** a component has a recent successful proof and a newer failed proof
- **THEN** its public reader returns 503 instead of presenting the older success as current health

#### Scenario: Evidence cannot be read
- **WHEN** the database is unavailable or the proof has expired
- **THEN** the public reader returns 503 within its deadline without exposing an exception

### Requirement: Scheduled checks prove their named operation
Protected scheduled checks SHALL prove a PostgreSQL write/read round trip for control, provider acceptance of a transactional test email, and persistence of a fresh nonce through write/read on one dedicated synthetic memory page. Email evidence SHALL expire within one hour. Memory evidence SHALL describe only the checked synthetic cell and responding gateway, rather than all customer vaults.

#### Scenario: Email provider accepts the test send
- **WHEN** the configured provider accepts the synthetic email with a message identifier
- **THEN** the check records send acceptance without claiming inbox delivery

#### Scenario: Memory write is not returned by the read
- **WHEN** a fresh nonce is written but the subsequent read returns different content
- **THEN** the check records a failed memory proof

### Requirement: Synthetic authority cannot reach customer data
Anonymous callers SHALL have read-only health access. Scheduled checks SHALL require dedicated scheduler authorization. The memory runner SHALL use only a dedicated synthetic cell bearer and configured synthetic page. Stored proofs SHALL contain only component, attempt identity, timestamps and success. Older attempts SHALL NOT replace newer evidence.

#### Scenario: Anonymous caller requests a synthetic run
- **WHEN** a caller lacks valid scheduler authorization
- **THEN** the scheduled route rejects the request before any database mutation, email send or memory call

#### Scenario: An older run completes late
- **WHEN** a delayed proof has an earlier start time than the stored proof
- **THEN** it cannot replace that newer result

### Requirement: Pod probes remain independent of functional status
Existing direct gateway and cell liveness and readiness probes SHALL retain their semantics. Functional health failure SHALL NOT restart pods, gate admission or change customer settings. Public gateway health SHALL read the memory proof through its separate reader.

#### Scenario: Synthetic memory fails while the gateway responds
- **WHEN** the synthetic memory check fails
- **THEN** public memory health returns 503 while direct gateway liveness continues to return its existing response

### Requirement: A public reader tells whether an alarm is active
The control plane SHALL serve a public GET reader for its alarms. It SHALL return 200 with `{"ok":true}` only when the newest report of every alarm is inactive and no alarm email is overdue, and 503 with `{"ok":false}` otherwise. An alarm email SHALL count as overdue when it has waited for an hour, or when it was given up within the last day.

#### Scenario: An alarm ends
- **WHEN** the newest report of the only active alarm says inactive and its emails went out
- **THEN** the reader returns 200

#### Scenario: An alarm email cannot be delivered
- **WHEN** no alarm is active but an alarm email was given up an hour ago
- **THEN** the reader returns 503

### Requirement: The alarm reader tells a new alarm from a lasting one without naming it
While it knows of an active alarm or an overdue alarm email, the alarm reader SHALL add a `state` that stays the same while the same alarms are active and changes when the set changes. The `state` SHALL be computed with a secret key, so that it reveals neither which alarms are active nor how many. When the alarms cannot be read, the answer SHALL hold no `state`.

#### Scenario: A second alarm joins one that lasts
- **WHEN** one alarm is active and another becomes active
- **THEN** the reader keeps returning 503 and its `state` changes

#### Scenario: An active alarm is reported again
- **WHEN** a sender repeats the report of an alarm that is already active
- **THEN** the `state` does not change

#### Scenario: The alarms cannot be read
- **WHEN** the database does not answer within the deadline
- **THEN** the reader returns 503 without a `state`, which a watcher can tell from an active alarm

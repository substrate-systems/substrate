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
Protected scheduled checks SHALL prove a PostgreSQL write/read round trip for control, provider acceptance of a transactional test email, and that one dedicated synthetic memory page gives back and finds the nonce last written to it. When that nonce is 55 minutes old or older, the memory check SHALL also write a fresh one and read it back. Email evidence SHALL expire within one hour. Memory evidence SHALL describe only the checked synthetic cell and responding gateway, rather than all customer vaults.

#### Scenario: Email provider accepts the test send
- **WHEN** the configured provider accepts the synthetic email with a message identifier
- **THEN** the check records send acceptance without claiming inbox delivery

#### Scenario: Memory write is not returned by the read
- **WHEN** a fresh nonce is written but the subsequent read returns different content
- **THEN** the check records a failed memory proof

#### Scenario: A search does not find the written text
- **WHEN** the page gives its nonce back but a search for the nonce does not return that version of the page
- **THEN** the check records a failed memory proof

#### Scenario: The memory check runs again within the hour
- **WHEN** the page holds a nonce that is less than 55 minutes old
- **THEN** the check proves it with a read and a search and adds no version to the page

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

### Requirement: A public reader tells whether an alarm is active and since when

The control plane SHALL serve a public GET reader for its alarms. It holds no proof of a component and so has no freshness limit. The one-second limit and the rules against caching, sends and writes of the other public readers apply to it.
It SHALL return 200 with `{"ok":true}` only when no alarm is active, no alarm email is overdue and the alarm receiver is configured. Otherwise it SHALL return 503 with `{"ok":false}`.

#### Scenario: An alarm ends

- **WHEN** the newest report of the only active alarm says inactive and its emails went out
- **THEN** the reader returns 200

#### Scenario: A cell is deleted

- **WHEN** the key watcher reports a pending or hidden deletion, which asks nobody to act
- **THEN** the reader does not count it as an alarm

### Requirement: The alarm reader says when the newest alarm began

While an alarm is active or an alarm email is overdue, and the reader can tell, it SHALL add `since`, the time at which the newest of them began. It SHALL name no alarm.

#### Scenario: A second alarm joins one that lasts

- **WHEN** one alarm is active and another becomes active
- **THEN** the reader keeps returning 503 and its `since` is later than before

#### Scenario: An active alarm is reported again

- **WHEN** a sender repeats the report of an alarm that is already active
- **THEN** `since` does not change

### Requirement: The alarm reader never calls unreadable alarms healthy

The alarm reader SHALL return 503 without `since` when the database does not answer within one second or when the alarm receiver's own token digest is missing or malformed, also while an alarm is active.
It reads only what the receiver stored. A sender that cannot deliver its reports stays unnoticed here, and the runbook SHALL say so.
An alarm email SHALL count as overdue when it has waited for an hour, or when it was given up and its report arrived within the last day.

#### Scenario: The receiver refuses alarms

- **WHEN** the receiver's token digest is malformed, so that it refuses every cluster alarm
- **THEN** the reader returns 503 without `since`, which a watcher can tell from an active alarm

#### Scenario: An alarm email cannot be delivered

- **WHEN** no alarm is active but the email of a report from an hour ago was given up
- **THEN** the reader returns 503

# Evermatter Cloud operator account actions

## Purpose

Let the operator act on verified deletion requests and lawful whole-account restrictions with a record the service can review.

## ADDED Requirements

### Requirement: The operator confirms one Cloud account

The operator page and admin API SHALL require operator authority. Each action SHALL use an exact Cloud account preview and a confirmation bound to its tenant, owner, admission, action, and current case. The service MUST reject stale or mismatched confirmations and return the prior outcome on an exact retry.

#### Scenario: An account changes after preview

- **WHEN** the owner address or admission changes before confirmation
- **THEN** the action changes neither that account nor another account, and the operator must preview again

#### Scenario: A caller has a deployment or customer credential

- **WHEN** the caller previews or confirms an operator account action
- **THEN** the service denies it without disclosing account details

### Requirement: The operator verifies an assisted deletion request

The operator SHALL record the explicit request, account-bound proof method and outcome, verification time, and case reference. When mailbox access is lost, the operator SHALL require independent evidence that verifies the owner. Missing or conflicting proof MUST keep deletion unapproved. Tenant Lock authorisation MUST still apply.

#### Scenario: The owner has lost the mailbox

- **WHEN** the owner verifies their enrolled factor without relying on the mailbox and requests deletion of the previewed account
- **THEN** the operator can record verified authority and start the notice period

#### Scenario: The requester knows the address but cannot prove ownership

- **WHEN** the operator cannot verify the requester or obtain the required Tenant Lock authorisation
- **THEN** the account does not enter deletion

### Requirement: Assisted deletion has a reversible notice period

The service SHALL notify the address on file and give the owner at least 72 hours after notice acceptance to object. If that mailbox is unavailable, the service SHALL also notify an independently verified contact and measure the window from acceptance there. An objection SHALL hold the case. An operator MUST explicitly commit after the window and recheck authority and legal holds.

#### Scenario: An objection reaches the service before commitment

- **WHEN** the owner objects while the case is open, including after the window ends
- **THEN** the operator records the objection and the case cannot enter deletion unless a fresh verified request starts a new window

#### Scenario: The verified case is committed

- **WHEN** the notice window has elapsed, the case is clear, and the operator confirms the same account
- **THEN** the shared deletion flow accepts the case at most once and reports deletion pending until its checks pass

### Requirement: A legal stop blocks whole-account service

The operator SHALL record the authority, reason, review date, and scope of any disclosure or preservation restriction. A stop SHALL deny serving across all of the account's cells and connected credentials. Normal owner sign-in and Home SHALL remain available for status, support, and permitted account actions.

#### Scenario: An assistant is still connected

- **WHEN** a stopped account's assistant tries to reach Cloud with a previously valid credential
- **THEN** Cloud denies access before reading cell data and directs the owner to Home where disclosure is lawful

### Requirement: A stop controls whether the owner can export

During a stop the owner SHALL retain the existing authenticated Home export when disclosure is permitted, including applicable Tenant Lock proof. When disclosure is barred, the service SHALL block requests, packing, and downloads, including previously issued links. The operator view SHALL distinguish a requested stop from verified enforcement.

#### Scenario: The legal basis permits disclosure

- **WHEN** the signed-in owner requests and downloads a permitted export
- **THEN** the owner receives the existing export without enabling assistant access or ordinary writes

#### Scenario: An export was open when disclosure became barred

- **WHEN** the owner retries a download or a worker finishes a previously queued export
- **THEN** the service delivers no archive and preserves material covered by a preservation requirement

### Requirement: The owner can understand and challenge a stop

Where lawful, Home and account email SHALL give the action, its scope and timing, a specific reason and legal basis, a case reference, and how to object. The operator SHALL record and review objections and notify the owner of the outcome. If disclosure is restricted, the service SHALL show and send only what is permitted and review the restriction on its recorded date.

#### Scenario: A reason cannot be disclosed yet

- **WHEN** disclosure restrictions prevent the service from giving the full reason
- **THEN** the service gives only the permitted status and remedy, records the deferral, and gives the reason when authorised

### Requirement: A stop neither starts nor consumes deletion time

The service SHALL leave the Paddle subscription and source state under their normal controls, keep billing management available, and refuse new checkout during a stop. A stop SHALL pause automatic deletion eligibility. On lift, the latest entitlement SHALL govern access and any applicable retention window SHALL resume with its unused time. A preservation requirement SHALL block explicit deletion.

#### Scenario: Paddle cancels while a stop is active

- **WHEN** Paddle confirms cancellation during a stop, then the operator lifts the stop
- **THEN** the owner enters the usual cancellation export window with its full duration and the stop has issued no deletion grant

#### Scenario: The provider state changes and an older stop is lifted

- **WHEN** the operator retries a lift after its stop was replaced
- **THEN** the newer stop stays in force
- **AND** lifting the matching stop uses the latest provider state and does not restore expired or revoked credentials

### Requirement: Account actions leave a limited private record

The service SHALL keep durable case events for authority, target, operator principal, timestamps, decisions, notices, objections, and outcome. Access and retention SHALL be restricted to operational, legal, and deletion-proof needs. The record MUST exclude memory contents, proof secrets, and copies of identity documents.

#### Scenario: An assisted deletion removes the account

- **WHEN** the normal Cloud scrub completes
- **THEN** the restricted case history retains only the minimum proof needed to account for the action

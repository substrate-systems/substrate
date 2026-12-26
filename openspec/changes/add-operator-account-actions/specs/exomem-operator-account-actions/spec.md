# Evermatter Cloud operator account actions

## Purpose

Let the operator act on verified deletion requests and lawful whole-account restrictions with a record the service can review.

## ADDED Requirements

### Requirement: The operator confirms one Cloud account

The admin API and CLI SHALL preview one exact account and show factor presence. A commit SHALL match the previewed tenant, owner, admission, cell generation, case revision, action, and retyped address. It MUST record the request or order reference and named address, plus how it links to the account if different. Stale or mismatched commits MUST be refused.

#### Scenario: An account or its authority differs from the preview

- **WHEN** ownership, admission, address, cell generation, or case revision changes, or the named address differs without a recorded link
- **THEN** the commit changes no account

#### Scenario: A caller has a deployment or customer credential

- **WHEN** the caller requests an operator preview or commit
- **THEN** the service denies it without disclosing account details

### Requirement: Assisted deletion follows recovery and verification

The runbook SHALL direct an owner who can sign in to Home. Otherwise the operator SHALL record the explicit request, account-bound evidence checks, and an independently verified reply address. Inconclusive proof MUST keep deletion unapproved. The assisted route MUST refuse Tenant Lock and direct the operator to individual support.

#### Scenario: An owner has lost their mailbox

- **WHEN** the owner can still sign in using a passkey
- **THEN** the runbook directs them to change their address or delete through Home

#### Scenario: The target uses Tenant Lock

- **WHEN** the operator attempts assisted deletion for a locked account
- **THEN** the service gives a clear refusal and the runbook directs support to the existing recovery and owner ceremony paths

### Requirement: The owner can end an assisted deletion case

The service SHALL queue notice to the address on file and the verified reply address. Nothing may enter assisted deletion until seven days after provider acceptance at the reply address. A bounce at the address on file MUST NOT stop that clock. A signed-in owner or the holder of its single-use objection link SHALL be able to end the case under the same lock as commit. The link MUST grant only that objection.

#### Scenario: The objection wins the lock

- **WHEN** a signed-in owner or the link holder objects before an assisted commit wins the case lock
- **THEN** the service ends the case and refuses commitment, including after seven days
- **AND** opening or replaying the link cannot sign in or delete the account

#### Scenario: The verified case is committed

- **WHEN** seven days have elapsed and the operator confirms the same eligible account and case by hand
- **THEN** the service enters the shared deletion gate at most once
- **AND** a provider bounce at the address on file does not prevent commitment

### Requirement: A legal case stops new account serving

The service SHALL record and enforce each legal stop across the account. MCP, discovery, uploads, media ticket issue and redemption, service credentials, and direct OAuth export requests SHALL check the same stop and return `503 CELL_NOT_READY`. In-flight calls MAY finish. A stop SHALL prevent re-key cutover and retirement while its marked source remains read-only.

#### Scenario: An assistant is still connected

- **WHEN** an assistant uses any previously valid credential after a stop commits
- **THEN** the service refuses it before serving new data or intercepting a transfer tool

#### Scenario: A legal stop overlaps re-key

- **WHEN** a marked source and a replacement exist at stop
- **THEN** the account gate stops serving and the re-key cannot cut over or retire either cell until the last stop is lifted

### Requirement: The owner can understand and challenge a stop

Home and one queued email per stop SHALL show the operator's reason, legal ground, and how to object by mail. The reason SHALL include any required facts, scope, timing, and redress. When disclosure is lawfully withheld, both SHALL show only stopped status and how to reach support. The operator SHALL record objections and outcomes privately.

#### Scenario: One reason is withheld

- **WHEN** a stop is marked withheld
- **THEN** Home and the email omit its reason and legal ground and give the support contact

### Requirement: Home export follows case disclosure restrictions

Home SHALL allow the usual owner export, including applicable Tenant Lock proof, unless an active case bars disclosure. A bar SHALL stop new packing and link delivery at once. Enforcement stays pending through the longest valid issued link. Stored versions follow normal expiry unless subject to legal preservation, which the operator MUST handle separately.

#### Scenario: A legal stop bars an already requested export

- **WHEN** a case bars disclosure while an export is queued or a direct URL is still valid
- **THEN** no new packing, publication, or link delivery starts
- **AND** the existing URL expires at the provider by the reported time

### Requirement: A stop preserves the account until lift

An active legal stop SHALL prevent unpaid expiry, cancellation expiry, and re-admission. The service SHALL refuse new, resumed, and resubscription checkout, keep billing management, and retain payment events for projection at lift. When the last stop lifts, a cancelled account SHALL get a fresh full cancellation window. A preservation restriction SHALL bar explicit deletion.

#### Scenario: A stop or replacement admission wins an unpaid expiry race

- **WHEN** the worker returns from Paddle with a claim for a cell whose admission, fingerprint, or eligibility changed
- **THEN** it grants no deletion and reports that expiry did not apply

#### Scenario: Paddle settles while stopped

- **WHEN** an issued checkout settles during a stop
- **THEN** the service records payment and keeps the account stopped until the last lift
- **AND** the service derives access from the latest billing state at lift

### Requirement: Lifting a stop removes only that legal ground

Lift SHALL confirm the current revision of one active case. It MUST leave all other active stops and pre-existing independent manual suspension in force. After the last legal stop lifts the service SHALL recalculate access from current entitlement without reviving an old credential or a deleted cell.

#### Scenario: Two orders apply to one account

- **WHEN** the operator lifts one of two active stops
- **THEN** the other still stops serving and any disclosure bar it owns still applies

### Requirement: Account actions leave a limited private record

One restricted case table SHALL keep append-only events for target, authority reference, operator principal, notices, objections, decisions, and outcomes. Evidence stays in the private case channel. Exact retries SHALL return the recorded outcome.

#### Scenario: An assisted deletion removes the account

- **WHEN** the Cloud account scrub completes
- **THEN** the minimal case history survives and contains no vault content, proof secret, or evidence copy

# Evermatter Cloud operator account actions

## Purpose

Let the operator act on verified deletion requests and lawful whole-account restrictions with a record the service can review.

## ADDED Requirements

### Requirement: The operator confirms one Cloud account

The admin API and CLI SHALL preview one exact account. A commit SHALL match the previewed tenant, owner, admission, cell generation, case revision, action, and retyped address. It MUST record the request or order reference, the named address, and checked evidence that ties them to this admission. Stale, mismatched or unverified commits MUST be refused.

#### Scenario: An account or its authority differs from the preview

- **WHEN** ownership, admission, address, cell generation, or case revision changes, or the named address differs without independently checked evidence
- **THEN** the commit changes no account

#### Scenario: A caller has a deployment or customer credential

- **WHEN** the caller requests an operator preview or commit
- **THEN** the service denies it without disclosing account details

### Requirement: Assisted deletion follows recovery and verification

The runbook SHALL direct an owner who can finish deletion in Home to Home. For any other unlocked owner the operator SHALL record the explicit request, evidence checks bound to this admission, and a separately verified reply address. Control of a reply address alone MUST NOT count as ownership. Inconclusive proof MUST keep deletion unapproved. The assisted route MUST refuse Tenant Lock.

#### Scenario: An owner has lost their mailbox

- **WHEN** the owner can sign in but cannot pass the mailbox check that Home needs
- **THEN** the operator can open an assisted case with the same evidence, notices and waiting period as for an owner who cannot sign in

#### Scenario: The target uses Tenant Lock

- **WHEN** the operator attempts assisted deletion for a locked account
- **THEN** the service gives a clear refusal and the runbook names the existing recovery and owner ceremony, or states that no path applies and escalates the request

### Requirement: The owner can end an assisted deletion case

The service SHALL send notice with an objection link to the address on file and the verified reply address. Assisted deletion MUST wait seven days after acceptance at the reply address and a recorded attempt to the address on file. A bounce at the reply address MUST hold the case; one at the address on file MUST NOT. A signed-in owner or link holder SHALL be able to end the case under the commit lock. A link MUST grant only that objection.

#### Scenario: The objection wins the lock

- **WHEN** a signed-in owner or the link holder objects before an assisted commit wins the case lock
- **THEN** the service ends the case and refuses commitment, including after seven days
- **AND** opening or replaying the link cannot sign in or delete the account

#### Scenario: The reply address bounces after acceptance

- **WHEN** a bounce is reported for the reply address before commitment
- **THEN** the service refuses commitment until a newly verified reply address has had its own seven days

#### Scenario: The verified case is committed

- **WHEN** seven days have elapsed and the operator confirms the same eligible account and case by hand
- **THEN** the service enters the shared deletion gate at most once
- **AND** a provider bounce at the address on file does not prevent commitment

### Requirement: A legal case stops new account serving

The service SHALL record and enforce each legal stop across the account. MCP, discovery, uploads, media ticket issue and redemption, service credentials, and direct OAuth export and import requests SHALL check the same stop and return `503 CELL_NOT_READY`. In-flight calls MAY finish. A stop SHALL prevent re-key cutover and retirement while its marked source remains read-only.

#### Scenario: An assistant is still connected

- **WHEN** an assistant uses any previously valid credential after a stop commits
- **THEN** the service refuses it before serving new data or intercepting a transfer tool

#### Scenario: An assistant changes an import during a stop

- **WHEN** a bearer caller starts, cancels or discards an import after a stop commits
- **THEN** the service refuses it under the import lock and the import keeps its state

#### Scenario: A legal stop overlaps re-key

- **WHEN** a marked source and a replacement exist at stop
- **THEN** the account gate stops serving and the re-key cannot cut over or retire either cell until the last stop is lifted

### Requirement: The owner can understand and challenge a stop

Home and one queued email per stop SHALL show the operator's reason, legal ground, and how to object by mail. The reason SHALL include any required facts, scope, timing, and redress. When disclosure is lawfully withheld, both SHALL show only stopped status and how to reach support. The operator SHALL record objections and outcomes privately and send the owner the outcome unless it is lawfully withheld.

#### Scenario: One reason is withheld

- **WHEN** a stop is marked withheld
- **THEN** Home and the email omit its reason and legal ground and give the support contact

### Requirement: Home export follows case disclosure restrictions

Home SHALL allow the usual owner export, including applicable Tenant Lock proof, unless an active case bars disclosure. A bar SHALL stop new packing and link delivery at once. Enforcement SHALL stay pending until storage refuses new requests on every issued link, and unverified while that time is unknown. Stored versions follow normal expiry unless subject to legal preservation, which the operator MUST handle separately.

#### Scenario: A legal stop bars an already requested export

- **WHEN** a case bars disclosure while an export is queued or a direct URL is still valid
- **THEN** no new packing, publication, or link delivery starts
- **AND** storage refuses new requests on the existing URL by the reported time

### Requirement: A stop preserves the account until lift

An active legal stop SHALL prevent unpaid expiry, cancellation expiry, and re-admission. The service SHALL refuse to open or reopen checkout, keep billing management and the return from a finished checkout, and retain payment events for projection at lift. When the last stop lifts, a cancelled account SHALL get a fresh full cancellation window. A preservation restriction SHALL bar both deletion routes under the lock they share.

#### Scenario: A stop or replacement admission wins an unpaid expiry race

- **WHEN** the worker returns from Paddle with a claim for a cell whose admission, fingerprint, or eligibility changed
- **THEN** it grants no deletion and reports that expiry did not apply

#### Scenario: Preservation and deletion are decided at the same time

- **WHEN** a preservation case and a deletion reach the tenant lock together
- **THEN** the first one stands, and a preservation case that comes second reports the conflict at once even while the cell is still live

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

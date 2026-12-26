# Evermatter Cloud tenant control plane

## MODIFIED Requirements

### Requirement: Account-to-cell mapping is authoritative and unambiguous

A tenant SHALL have at most one non-deleted Cloud cell, except that an active re-key can have a marked source and one replacement. During re-key the mapping SHALL resolve to the marked source until cutover. Tenant and cell IDs MUST be opaque server-generated values that public callers cannot choose.

#### Scenario: Ready tenant resolves its cell

- **WHEN** an authenticated principal's tenant has one non-deleted cell row
- **THEN** the control plane resolves that exact cell and its desired state

#### Scenario: Mapping is absent or ambiguous

- **WHEN** the tenant has no non-deleted cell, or a write would introduce a second live cell outside re-key
- **THEN** resolution fails closed with a stable content-free error, or the database refuses the write
- **AND** no historical, neighboring, or default cell is selected

### Requirement: Exomem deletion is complete, product scoped, and externally verified

Exomem SHALL require fresh single-use owner confirmation or an eligible assisted commitment. Both SHALL use one atomic gate that respects legal preservation, revokes Exomem access, and queues cell deletion. The tenant SHALL stay `deletion_pending` until billing is settled and the account is scrubbed. Shared identity and Endstate data MUST remain intact.

#### Scenario: Confirmed deletion completes

- **WHEN** an owner consumes a valid fresh deletion confirmation, and billing cancellation and the scrub succeed
- **THEN** the tenant becomes deleted, no Exomem route remains usable, and only the permitted content-free records remain

#### Scenario: An operator commits a verified deletion

- **WHEN** the operator commits an eligible case after the notice period
- **THEN** it enters the same deletion gate and worker path as owner confirmation
- **AND** a concurrent confirmation cannot start another deletion

#### Scenario: Storage destruction is still pending

- **WHEN** the cell row is `deleted` but billing cancellation or the scrub has not yet succeeded
- **THEN** the tenant stays `deletion_pending` and the periodic sweep retries
- **AND** Home and APIs do not claim deletion is complete

#### Scenario: A platform backup remains after account closure

- **WHEN** the account has closed and the controller reports cell removal
- **THEN** the completion email states both outcomes and describes when retained copies expire as a period
- **AND** it goes to the verified reply address for assisted deletion, or the address on file for self-service

#### Scenario: An account closes before the controller proves removal

- **WHEN** account closure is recorded but the controller has yet to confirm cell removal
- **THEN** status shows cell removal pending and the service withholds the completion email

#### Scenario: User also has Endstate data

- **WHEN** that user deletes Exomem
- **THEN** their shared identity and Endstate credentials, subscriptions, and backups remain unchanged

## ADDED Requirements

### Requirement: Unpaid expiry applies to one claimed admission and cell

For every unpaid expiry the sweep SHALL claim the exact admission, cell generation, and billing fingerprint under lock. After any provider call it MUST recheck the claim, current eligibility, and active stops under lock. A stale claim MUST NOT mark a cell deleted or issue a deletion grant.

#### Scenario: A matching claim wins before a legal stop

- **WHEN** unpaid expiry commits the grant before a legal stop acquires the tenant lock
- **THEN** the stop reports that deletion has already committed
- **AND** it does not claim that it can preserve that cell

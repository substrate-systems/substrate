# Evermatter Cloud tenant control plane

## MODIFIED Requirements

### Requirement: Exomem deletion is complete, product scoped, and externally verified

Exomem SHALL require fresh single-use owner confirmation or verified operator authorisation after the assisted notice period. Both SHALL use one atomic deletion gate that respects legal preservation, revokes Exomem sessions and tokens, gates entitlement, and queues cell deletion. The tenant SHALL stay `deletion_pending` until billing is settled and the tenant is scrubbed. Shared identity and Endstate data MUST remain intact.

#### Scenario: Confirmed deletion completes

- **WHEN** an owner consumes a valid fresh deletion confirmation, and billing cancellation and the scrub succeed
- **THEN** the tenant becomes deleted, no Exomem route remains usable, and only the permitted content-free records remain

#### Scenario: An operator commits a verified deletion

- **WHEN** the approved assisted case is consumed after the notice period
- **THEN** it enters the same deletion gate and worker path as owner confirmation
- **AND** a concurrent confirmation cannot start another deletion

#### Scenario: Storage destruction is still pending

- **WHEN** the cell row is `deleted` but billing cancellation or the scrub has not yet succeeded
- **THEN** the tenant stays `deletion_pending` and the periodic sweep retries
- **AND** Home and APIs do not claim deletion is complete

#### Scenario: A platform backup remains after account closure

- **WHEN** the account has been scrubbed but external absence or expiry has not been verified
- **THEN** the service distinguishes account closure from verified storage expiry and does not claim that every copy is gone

#### Scenario: User also has Endstate data

- **WHEN** that user deletes Exomem
- **THEN** their shared identity and Endstate credentials, subscriptions, and backups remain unchanged

# Evermatter Cloud entitlements

## RENAMED Requirements

- FROM: `### Requirement: Billing termination precedes tenant destruction`
- TO: `### Requirement: Verified billing termination precedes account closure`

## MODIFIED Requirements

### Requirement: Verified billing termination precedes account closure

Product-scoped deletion SHALL serialize with checkout binding and allow cell destruction without waiting for Paddle. Before closing the account, the service SHALL verify termination of the exact bound billing reference in its stored environment and recheck the complete reference under lock. It MUST cancel a pending transaction or the subscription it created if it settled.

#### Scenario: Deletion starts before checkout binding

- **WHEN** deletion locks the tenant before a newly created Paddle transaction can be bound
- **THEN** the transaction is not retained as an authoritative tenant reference and checkout fails closed

#### Scenario: Deletion starts with a pending transaction

- **WHEN** a deletion-pending tenant has a draft or ready Paddle transaction
- **THEN** the control plane owner-validates and cancels that exact transaction before account closure
- **AND** disabling or rotating the currently saleable price does not disable cleanup of the stored transaction

#### Scenario: Provider returns not found during termination

- **WHEN** the configured Paddle account returns not found for a retained transaction or subscription
- **THEN** the service treats the response as unverified, retries billing termination, and keeps account closure pending
- **AND** cell removal can proceed independently

#### Scenario: Checkout completes while deletion is canceling billing

- **WHEN** the pending transaction completes or a webhook promotes a subscription during deletion
- **THEN** the service discovers and cancels that subscription or the fingerprint check fails for a safe retry
- **AND** stale termination evidence cannot close the account

#### Scenario: Billing proof and deletion checkpoint commit together

- **WHEN** verified termination still matches the complete billing fingerprint under the tenant lock
- **THEN** one transaction scrubs the references and marks the account closed
- **AND** a concurrent webhook cannot reattach billing

# Operator actions for Evermatter Cloud accounts

## Why

The operator needs to honour a verified deletion request when the owner cannot use the account mailbox. The operator also needs to enforce a lawful whole-account restriction and give the owner a way to challenge it.

## What Changes

- Add one account panel to the operator page for assisted deletion, legal stops, and lifting a stop.
- Give assisted deletion a notice and objection period before it enters the existing Cloud deletion flow.
- Keep Home available during a legal stop. Let the owner export through Home when the legal basis permits it.
- Record decisions, notices, and outcomes without storing vault contents. This change covers whole accounts and human decisions.

## Capabilities

### New Capabilities

- `exomem-operator-account-actions` covers account selection, assisted deletion, legal stops, and case records.

### Modified Capabilities

- `exomem-tenant-control-plane` accepts verified operator authorisation at the same deletion boundary as owner confirmation.

## Impact

Operator page and admin API, account notice email, Home, the Cloud gateway and export delivery, and the tenant lifecycle. Paddle termination stays in the existing deletion flow. Item-level action and automated decisions are outside scope.

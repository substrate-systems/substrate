# Operator actions for Evermatter Cloud accounts

## Why

The service needs to honour verified deletion requests from owners who cannot sign in. The operator also needs to enforce a lawful whole-account restriction and give the owner a way to challenge it.

## What Changes

- Give the operator one script and admin API for previewing and confirming one account action.
- Start with self-service recovery. If that cannot restore access, allow operator-assisted deletion after a seven-day objection period.
- Put whole-account legal stops and lifts under private case records. Keep Home and permitted exports available.
- Ship assisted deletion and legal stops separately. Item-level action and automated decisions are outside scope.

## Capabilities

### New Capabilities

- `exomem-operator-account-actions` covers target confirmation, assisted deletion, legal stops, and case records.

### Modified Capabilities

- `exomem-tenant-control-plane` shares the deletion gate and binds unpaid expiry to one admission and cell.
- `exomem-hosted-entitlements` distinguishes cell removal from the billing checkpoint for account closure.
- `exomem-hosted-mcp-oauth` refuses new serving during an account stop.
- `exomem-cloud-service-credentials` answers `503` for discovery during a stop.
- `exomem-home` offers objections to assisted deletion and applies case restrictions to export.

## Impact

Operator script and API, Home and account notices, Cloud serving and export boundaries, the tenant lifecycle, and Paddle checkout and settlement.

# Tasks

## 1. Ship assisted deletion

- [ ] 1.1 Add the private case table, admin route, and CLI preview and commit. Test authority, a named-address mismatch with and without checked evidence, retargeting, admission and generation changes, and exact retries.
- [ ] 1.2 Document recovery first, what evidence is insufficient, the Tenant Lock refusal and its uncovered case. Test an owner who can sign in but not delete, inconclusive evidence, reply verification, both notices, a provider outage, acceptance without a message ID, a failed delivery at each address, and the last commit date.
- [ ] 1.3 Add the Home banner and objection action plus the link in both notices. Test deliberate submission, token scope, single use, both outcomes of the objection/commit race, a second open case, a withdrawn case, and an address change during the wait.
- [ ] 1.4 Reuse the deletion gate. Test owner and operator commitment, concurrent retries, cell removal during Paddle failure, exact billing proof, and completion copy and recipients.
- [ ] 1.5 Run the assisted deletion drill below before enabling the script's deletion action.

## 2. Ship legal stops and lifts

- [ ] 2.1 Add legal cases, multi-case ownership, and lift. Test legacy suspension, preservation against both deletion routes in both orders, stale case revision, the refusal of a marked cell, and entitlement recomputation.
- [ ] 2.2 Gate serving, transfers, discovery, media tickets, service credentials, and direct OAuth export and import. Test existing and replacement admissions and the cut-off for in-flight calls.
- [ ] 2.3 Gate Home export requests and links. Test default and barred Home export, a link request that waits while the bar commits, locked and legacy archives, and the signed expiry bound of pre-issued URLs.
- [ ] 2.4 Claim unpaid expiry under lock and recheck after Paddle. Test both race outcomes, replacement admissions, and no-billing-reference claims. Test cancellation expiry, re-admission during a stop, and the restarted unpaid hold after a lift.
- [ ] 2.5 Gate checkout, return, and binding. Test late payment, a full new cancellation window at last lift, notices, and billing management.
- [ ] 2.6 Add the Home statement, email, and private objection outcome. Test required notice facts, the reply with the outcome, withholding, and two overlapping legal grounds.
- [ ] 2.7 Run the legal stop drill below before enabling the stop and lift actions.

## Sandbox drills

Use disposable accounts, sandbox Paddle, a mail sink, and isolated controller and storage credentials. Verify the configuration cannot reach production. Keep one neighbouring tenant untouched in each drill.

### Assisted deletion

1. Preview a sandbox account with an unusable mailbox and verify the reply address.
2. Start the case and object once. Check Home, notice acceptance, and the refused commit.
3. Open a fresh case. Advance the test clock seven days, commit, and replay the action.
4. Verify cell removal, Paddle cancellation, account closure, receipt at the verified reply address, and the neighbouring tenant.

### Legal stop

1. Stop a sandbox tenant with a connected assistant. Check refusal, the Home reason, and the notice.
2. Export through Home, then apply a second case that bars export. Verify that new requests and link delivery stop.
3. Check both kinds of pre-issued URLs after their stated expiry. Submit an objection and record the outcome.
4. Cancel in Paddle, check both lifts and the fresh retention window, and verify the neighbouring tenant.

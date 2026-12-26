# Tasks

## 1. Operator account panel and case records

- [ ] 1.1 Add exact lookup, preview, confirmation, and private audit events. Test authority, stale previews, retries, and two neighbouring tenants.
- [ ] 1.2 Add retention and delivery tracking. Test case proof after scrub, scheduled expiry, and safe request logs.

## 2. Assisted deletion

- [ ] 2.1 Verify the owner and send the objection notice. Test lost mailboxes, unverified contacts, bounces, objections, and attempt expiry.
- [ ] 2.2 Share the irreversible deletion gate. Test self-service, Tenant Lock, preservation, concurrent commits, and Paddle retry without duplicate deletion.
- [ ] 2.3 Correct completion copy in the shared delivery. Test active removal, known and unknown backup expiry, and recipient binding.

## 3. Legal stops

- [ ] 3.1 Apply and lift the stop under lifecycle locks. Test OAuth, service credentials, admission, re-key, and delayed reconciliation.
- [ ] 3.2 Gate export delivery. Test Home export on a stopped cell, locked and legacy archives, and pre-issued download refusal.
- [ ] 3.3 Preserve billing management and pause retention. Test cancellation before and during a stop, repeated stops, and lift with changed entitlement.
- [ ] 3.4 Add the Home statement, email, review reminder, and objection outcome. Test notice restrictions, receipt retries, and the published support wording.

## 4. Isolated acceptance

- [ ] 4.1 Prove the admin response budget on generated data. Record p95 and check that work stays bounded to the selected account.
- [ ] 4.2 Run each drill below with real sandbox clients. Record the observed results and evidence for the service owner before enabling the actions.

Use disposable tenants, isolated storage and controller credentials, Paddle sandbox, and a mail sink. Verify that every integration rejects production destinations. Keep a second tenant as an untouched control.

### Assisted deletion drill

1. Request deletion for a sandbox Paddle tenant with no access to the primary mailbox. Verify the enrolled factor and alternate contact.
2. Record an objection, then confirm that the commit is refused and access still works. Reopen with a fresh verified request.
3. Advance the test clock past the new notice period. Commit once and replay it. Check the deletion gate and the adjacent tenant.
4. Verify Paddle cancellation, the cell grant, controller and storage evidence, account scrub, and completion notice. Treat unobserved provider expiry as pending.

### Legal stop drill

1. Stop another sandbox tenant with a connected assistant. Verify the statement in Home and email, and refusal in the assistant.
2. Export through Home. Apply a disclosure restriction and retry the issued download. Verify blocked export and preserved data.
3. Object through support, cancel through the Paddle portal, and advance across the former expiry. Verify no deletion grant.
4. Lift after human review. Verify the outcome notice, the resumed export window, and the latest billing state. Check the adjacent tenant.

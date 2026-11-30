## 0. Decisions before the build

- [x] 0.1 The operator approves this proposal and decides the setting's default (`design.md`, Decided).
- [ ] 0.2 A Claude Design artifact holds the digest email, in the Evermatter email design, light and dark. It gates the first send (4.1), not the build.
- [ ] 0.3 Brevo's plan's daily limit covers the digest's daily limit plus the day's other mail, and that daily limit times the days from a month's first page to its expiry covers the month's recipients at the load target (about 10,000). The daily limit, not the monthly volume, is the binding plan limit. It gates growth past that daily capacity, not the first send (4.1), which reaches a few owners.

## 1. Notes source

- [x] 1.1 Evermatter (its own OpenSpec change): every release attaches `release-notes.json` with only its own notes, with an empty `releases` list when it has none, in its own release job that no other release step waits on; its GitHub release page starts with a "What's new" section, written once per release.
- [x] 1.2 The daily route lists the month's releases with a read-only GitHub token, fetches and validates each release's notes with a timeout, keeps each fetched file with the month's record, and waits while any release's notes are missing.

## 2. Selection

- [x] 2.1 The model provider integration and the monthly call with a structured-output schema that returns ranked note identifiers (release version and position), and the 3-change bar.
- [x] 2.2 The operator approval page: the operator's blind pick first (a pick of none skips the month), then the selection, the notes left out, the missing releases with an accept-without action, and the rendered email; approve, edit, skip and stop; lapsed months.
- [x] 2.3 After three counted months (a blind pick and a ranking, whatever the operator decided) under one model identity and prompt hash, the approval page shows each month's score over the larger pick count, offers the recorded switch to send without approval only when every score is at least two thirds, and withdraws the offer when a later counted month scores lower.

## 3. Sending

- [x] 3.1 Migration: the owner's digest setting, and each month's selection with its approval.
- [x] 3.2 The `whats_new_digest` outbox kind at a new lowest send priority, stored as a send tier on the row with an index the claim reads, queued in pages of at most 200 rows per tick, within the daily limit (3.6), by the per-minute delivery job after the month's send time (24 hours after a switch-on build), with its send-time re-check and the provisional template (the design artifact of 0.2 replaces it before the first send).
- [x] 3.3 `List-Unsubscribe` and `List-Unsubscribe-Post` in `sendTransactionalEmail`; the POST-only unsubscribe route, its page and its key rotation (`..._PREVIOUS`); the Home setting.
- [x] 3.4 The privacy page names the monthly update email.
- [x] 3.5 The setting's default: off for existing owners with the Home invitation, on for a new owner whose signup showed the switch and left it on (a request without the choice starts off), and the audited operator action that turns it on for an existing owner who asked.
- [x] 3.6 The daily limit: `EXOMEM_WHATS_NEW_DAILY_LIMIT` in configuration with no default; each tick queues at most the limit less the digests pending or leased and those sent in the last 24 hours, read from the outbox; nothing queued while it is unset; at its expiry the month closes and stores the owners it left; the approval page's limit, forecast days, and forecast or stored count past expiry; and the email health proof leaves out the digest's waiting and expired rows.

## 4. Acceptance

- [ ] 4.1 The first month's email, in the final design of 0.2 and approved by the operator, reaches owners once, after every other queued email; a one-click unsubscribe turns the setting off; the received test message's DKIM-Signature `h=` list covers `List-Unsubscribe` and `List-Unsubscribe-Post`, and Brevo adds no second `List-Unsubscribe`.

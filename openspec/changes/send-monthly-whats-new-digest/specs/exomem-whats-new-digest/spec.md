## ADDED Requirements

### Requirement: The month's changes are picked from every release of the month

The system SHALL select, from the user notes of all of a month's releases, at most 6 changes that a typical owner would notice, ranked. When fewer than 3 changes qualify, the system SHALL select none and send no digest that month.

#### Scenario: A month with many changes

- **WHEN** a month's releases carry 200 user notes
- **THEN** the selection holds between 3 and 6 of them

#### Scenario: A quiet month

- **WHEN** fewer than 3 of a month's notes would interest a typical owner
- **THEN** no owner receives a digest for that month

### Requirement: The first month is configured

The system SHALL build no month's selection before a configured first month, and none while no first month is configured. The approval page SHALL show that no first month is set while none is configured.

#### Scenario: Before the first month

- **WHEN** the daily route runs for a month before the configured first month
- **THEN** it builds no selection for that month

#### Scenario: No first month is configured

- **WHEN** the daily route runs and no first month is configured
- **THEN** it builds nothing, and the approval page shows that no first month is set

### Requirement: The digest shows each change as its note

The digest SHALL show each selected change as its note's own title and sentence, and a note without a title as its sentence alone. The digest SHALL end with a link to Evermatter's public release list, where every change appears.

#### Scenario: A note without a title

- **WHEN** a selected note has no title
- **THEN** the digest shows its sentence alone

#### Scenario: An owner wants every change of the month

- **WHEN** an owner opens the link at the end of a digest
- **THEN** Evermatter's public release list opens, with each release's notes at the top of its page

### Requirement: Missing release notes stay visible

The system SHALL treat a release whose notes cannot be read as notes missing, never as no notes. The approval page SHALL name each such release. A month with a missing release MUST NOT send unless the operator accepts it without that release.

#### Scenario: One release lacks its notes

- **WHEN** one of the month's releases has no readable notes
- **THEN** the month waits, the approval page names that release, and the next daily run tries it again

#### Scenario: The operator accepts a month with a missing release

- **WHEN** the operator accepts the month without a named missing release
- **THEN** the month's selection is built from the other releases

### Requirement: Each owner receives at most one digest a month, about what their cell runs

The system SHALL queue at most one digest per owner and month, with only selected changes from releases at or below the owner's cell's running release. The system MUST NOT send a digest to a reviewer account, to an owner whose running release is unknown or whose cell is not running, or to an owner left with fewer than 3 changes.

#### Scenario: An owner whose cell lags

- **WHEN** the selection includes a change from a release newer than the owner's cell runs
- **THEN** that owner's digest leaves the change out

#### Scenario: The route runs again

- **WHEN** the per-minute delivery job runs again for a month it already queued
- **THEN** no owner receives a second digest

### Requirement: Digests never delay other email

Digest emails SHALL have the lowest send priority of all outbox kinds, and the system SHALL queue them in bounded passes. Waiting digests SHALL NOT slow the claim of any other email. The digests pending, leased or sent within any 24 hours SHALL NOT exceed the configured daily limit.

#### Scenario: A payment email during the digest send

- **WHEN** a payment-failed email is queued while digests are still waiting to send
- **THEN** the payment-failed email is sent before the remaining digests

#### Scenario: A full queue of digests

- **WHEN** 10,000 digests wait in the outbox
- **THEN** the claim of the next email reads an index in send-priority order and does not sort the waiting digests

#### Scenario: A month with more recipients than the daily limit

- **WHEN** a month has more recipients than the daily limit
- **THEN** at most the daily limit of digests is sent in any 24 hours, retries and a burst after an outage included, and the rest wait for the following days
- **AND** once the month's digests would be expired, no more are queued, and the month records how many owners got none

### Requirement: An owner can stop the digest in one step

Every digest SHALL carry the `List-Unsubscribe` and `List-Unsubscribe-Post` headers and a link to an unsubscribe page. Only a POST SHALL change the setting. The unsubscribe and Home's "Monthly update email" setting SHALL change the same value. The system MUST NOT send a digest to an owner whose setting is off at send time.

#### Scenario: One-click unsubscribe

- **WHEN** an owner's mail client sends the one-click unsubscribe POST
- **THEN** the setting is off, Home shows it off, and no later digest is sent

#### Scenario: A link scanner opens the link

- **WHEN** a link scanner sends a GET request to the unsubscribe link
- **THEN** the setting is unchanged

#### Scenario: Turned off while queued

- **WHEN** an owner turns the setting off after the month's digest was queued but before it was sent
- **THEN** the digest is not sent

### Requirement: The operator approves the pick until a measurement replaces approval

The system MUST NOT queue a month's digests before the operator approves or edits that month's selection, until the operator turns on sending without approval. A blind pick of none SHALL skip the month at once. A month that the operator skips or stops, or that is still waiting when the next month's record is created, SHALL never be sent.

#### Scenario: The operator's pick comes first

- **WHEN** the operator opens a month's approval page
- **THEN** the page takes the operator's own pick before it shows the model's ranking

#### Scenario: A pick of none skips the month

- **WHEN** the operator records a blind pick of none
- **THEN** the month is skipped at once, and the model's ranking is still recorded for the measurement

#### Scenario: Before approval

- **WHEN** the per-minute delivery job runs while the month's selection waits for approval
- **THEN** it queues no email

#### Scenario: A month lapses

- **WHEN** the next month's record is created while an earlier month still waits for approval
- **THEN** the earlier month is shown as lapsed, and no digest for it is ever sent

#### Scenario: The operator stops a month

- **WHEN** the operator stops a month that is ready to queue or queued
- **THEN** the month is skipped, and a digest of it that still waits in the outbox is not sent

### Requirement: The measurement scores the model against the operator's blind pick

A month SHALL count toward the measurement when it has the operator's blind pick and the model's ranking under one model and prompt, whatever the operator then decided. A month where exactly one side picked none SHALL score 0, a month where both picked none SHALL be quiet and SHALL NOT count, and any other month SHALL score the notes in both picks divided by the larger of the two pick counts.

#### Scenario: A skipped month counts

- **WHEN** the operator skips a month in which the model picked 3 changes
- **THEN** the month scores 0 and counts toward the measurement

#### Scenario: A quiet month does not count

- **WHEN** the model returned none and the operator's blind pick is none
- **THEN** the month is quiet and does not count toward the measurement

### Requirement: Sending without approval needs a passing measurement and a window

The system SHALL offer the switch to send without approval only after three counted months that each score at least two thirds, SHALL withdraw the offer when a later counted month under the same model and prompt scores below that, and SHALL record the scores and the operator's choice. A month that goes out without approval SHALL wait 24 hours, shown as "ready, sends after <time>", so the operator can stop it.

#### Scenario: The measurement passes

- **WHEN** three counted months each score at least two thirds under one model and prompt
- **THEN** approval stays required until the operator turns on sending without approval

#### Scenario: A later month withdraws the offer

- **WHEN** the switch is offered and a later counted month under the same model and prompt scores below two thirds
- **THEN** the page withdraws the offer and says so

#### Scenario: The window before a month goes out without approval

- **WHEN** a month is built while the operator's switch is on
- **THEN** the page shows it as "ready, sends after <time>" 24 hours ahead, and no digest is queued before then

#### Scenario: The model changes after the switch

- **WHEN** the operator turned on sending without approval and the configured model, the model that the API reports, or the prompt later differs from the one measured
- **THEN** the next month waits for the operator's approval again

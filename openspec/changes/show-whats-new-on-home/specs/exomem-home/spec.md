## ADDED Requirements

### Requirement: Home shows what changed since the owner last looked

When the owner's cell serves release notes, Home SHALL show a "What's new" entry in its header, marked as not read, that opens the notes of each release newer than the dismissed version, up to the running version, newest release day first. Before the first dismissal, Home SHALL show only releases dated after the day the cell was created. Home SHALL show no entry when no release qualifies (except from "Got it" to a reload), when the cell image serves no notes, or when the cell cannot be reached.

#### Scenario: A new release carries a note

- **WHEN** the cell moved from 1.2.0 to 1.3.0, 1.3.0 has a note, and the owner dismissed at 1.2.0
- **THEN** Home shows the What's new entry, opening it shows the 1.3.0 note's title, and opening the title shows its sentence

#### Scenario: New owner

- **WHEN** an owner whose cell was created today opens Home for the first time
- **THEN** Home shows no notes from releases before today

#### Scenario: Older cell image

- **WHEN** the cell does not serve the `whats_new` section
- **THEN** Home shows no What's new entry and no error

### Requirement: Each change shows as a short title

Home SHALL show each note as its short title, which opens its sentence. A note served without a title SHALL show its sentence.

#### Scenario: Owner opens a title

- **WHEN** the owner opens a change's title in the What's new pane
- **THEN** Home shows that change's sentence under its title

#### Scenario: Older cell image without titles

- **WHEN** the cell serves notes as sentences only
- **THEN** Home shows each sentence in place of a title

### Requirement: A long list of changes stays short

When a shown note names a group, Home SHALL show the newest four changes open and every other change behind one row for its group, closed at first, with the number of changes in it. Home SHALL show up to six changes open without rows for their groups. Notes in the group `fix` SHALL stand behind one row, "Smaller fixes", after the groups; where the shown notes are all fixes, the same numbers of them SHALL show open. Each change SHALL show in one place only.

#### Scenario: More changes than fit at a glance

- **WHEN** the releases to show hold six notes in `find`, then one in `lists` and two in `fix`
- **THEN** the pane shows the first four notes, the rows "Finding things" with 2 and "Lists and plans" with 1, and the row "Smaller fixes" with 2 last

#### Scenario: A few changes

- **WHEN** the releases to show hold three notes in `find`, three in `save` and one in `fix`
- **THEN** the pane shows the six changes and the row "Smaller fixes" with 1

#### Scenario: Only small fixes

- **WHEN** the releases to show hold one note, in `fix`
- **THEN** the pane shows that note open and no row

#### Scenario: Cell image without groups

- **WHEN** the cell serves notes without groups
- **THEN** Home shows the notes of the newest two release days and one row for the older days, with their number and dates

### Requirement: The groups have fixed names and a fixed order

The rows SHALL be, in this order: "Finding things" (`find`), "Saving and editing" (`save`), "Lists and plans" (`lists`), "Pictures, files and recordings" (`media`), "Apps and your own server" (`apps`), "Privacy and sharing" (`privacy`), "Speed and reliability" (`speed`), and "Other changes" for a note without a known group. Home SHALL show no row without changes.

#### Scenario: A group that Home does not know

- **WHEN** a newer cell image serves a note with a group that Home does not know, and the note is not among the open changes
- **THEN** Home shows that note behind "Other changes", and every other note in its place

### Requirement: The owner dismisses What's new

The opened notes SHALL offer "Got it", which records the version Home rendered for the owner's tenant. The record SHALL keep the higher of the stored and posted versions and SHALL refuse a value that is not a release version. After a dismissal the mark SHALL go and the notes SHALL stay readable, under an entry without the mark, until Home reloads. A reload SHALL show no notes up to that version.

#### Scenario: Owner presses Got it

- **WHEN** the owner presses "Got it" on notes up to 1.3.0 and reloads Home
- **THEN** Home shows no What's new entry until a newer release with a note arrives

#### Scenario: Stale tab

- **WHEN** a tab still showing 1.2.0 posts a dismissal after another tab dismissed at 1.3.0
- **THEN** the stored version stays 1.3.0

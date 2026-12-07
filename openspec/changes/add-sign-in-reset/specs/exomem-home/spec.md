## ADDED Requirements

### Requirement: Home shows a waiting or cancelled reset

Home SHALL show an owner a waiting reset with its due time, and an owner-proved cancelled reset with when it was requested and when and how it ended, plus the advice that whoever asked can read the account email, so the owner changes it. The waiting card SHALL offer "Cancel the reset" only when the session's `auth_methods` hold a factor — else a factor check, which cancels by trigger — and SHALL show a refusal.

#### Scenario: The owner signs in during a waiting reset

- **WHEN** a reset waits and the owner signs in with a passkey
- **THEN** Home says when the reset was requested, that it was cancelled when the owner signed in, and advises changing the account email because whoever asked can read it

#### Scenario: A proof cancelled it elsewhere

- **WHEN** an owner-proved reset was cancelled on the cancel page or by a factor check
- **THEN** Home says when the reset was requested and the way it was cancelled, and advises changing the account email because whoever asked can read it

#### Scenario: The owner cancels from Home

- **WHEN** an owner session sees a waiting reset and chooses "Cancel the reset"
- **THEN** with a factor in the session's `auth_methods` the reset is cancelled with the reason `home`, owner-proved, new starts blocked — and Home stops showing it as waiting; a session that proved only the emailed code is refused, because the mailbox alone cancels nothing

#### Scenario: A mailbox-only session gets a factor check instead

- **WHEN** a session that proved only the emailed code sees a waiting reset on Home
- **THEN** the card offers a factor check, not "Cancel the reset" — and passing the check cancels the reset by trigger

#### Scenario: Home shows the block and the lift

- **WHEN** an owner-proved reset was cancelled and the account's block stands
- **THEN** Home's cancelled-reset card says a new reset cannot start before the block's end — sooner only when the account email changes or an owner allows it, and securing the mailbox alone does not lift it — and, for a session whose `auth_methods` hold a factor, offers "Allow a reset again", which lifts the block

## MODIFIED Requirements

### Requirement: Home manages passkeys, the authenticator app and codes

Home SHALL list each passkey with its name, "Synced" or "This device only", and the dates it was added and last used, with "Rename" and "Remove". Home SHALL offer "Add a passkey", "Add a security key", adding or removing the authenticator app, replacing the recovery code and adding or removing the contact code. One query SHALL load the list and a locked authenticator app. Before the first factor is saved, Home SHALL say what losing every factor and every code costs: the account, or — when a reset could start, that is with the reset on, the keys side's records wired and the tenant lock off — a seven-day reset.

#### Scenario: Every passkey is on one device

- **WHEN** every passkey of an account is "This device only" and it has no authenticator app
- **THEN** Home suggests adding another passkey or an authenticator app

#### Scenario: An owner removes a passkey

- **WHEN** an owner removes a passkey after a recent factor check
- **THEN** Home removes it from the list and tells the browser's passkey provider which passkeys the account still accepts

#### Scenario: The tenant lock is on

- **WHEN** the tenant lock is on
- **THEN** Home's recovery-code controls lead to the tenant lock's ceremony, not to sign-in's own replacement

#### Scenario: A recovery session opens Home

- **WHEN** a person with a recovery session opens Home
- **THEN** Home shows only adding a passkey or an authenticator app, and sign-out
- **AND** Home asks for an emailed code only when the session's own mailbox proof is used or more than 10 minutes old, and for the recovery or contact code when the session holds no code-key signature and the account holds a code key

#### Scenario: The first factor

- **WHEN** an owner without a factor starts adding a passkey or an authenticator app
- **THEN** Home sends a code to the account's email and asks for it before the ceremony, unless the session signed in with the emailed code or an invitation less than 10 minutes ago and has not used that proof
- **AND** Home says that losing every factor and every code loses the account, or, when a reset could start — the reset on, the keys side's records wired and the tenant lock off — needs a seven-day reset, then shows the recovery code to save

#### Scenario: After a recovery

- **WHEN** an owner adds a factor after a recovery or opens Home after a finished reset
- **THEN** Home lists the apps that the recovery or reset disconnected and how to connect each again, until the owner acknowledges the list

#### Scenario: A locked authenticator app

- **WHEN** the account's authenticator app is locked after 100 consecutive misses
- **THEN** Home shows it as locked and offers to remove it after a passkey check

## ADDED Requirements

### Requirement: Home recommends sign-in protection and lets the owner skip it

Home SHALL recommend the passkey or the authenticator app that the account lacks: once after sign-up, once at an existing account's first Home visit after factors roll out, and again when the owner turns on the tenant lock. The recommendation SHALL say that anyone who can open the account's email can sign in without one, offer "Add a passkey" first and the authenticator app second, and close with "Not now". Home SHALL NOT require either.

#### Scenario: A new owner skips

- **WHEN** a new owner chooses "Not now" on the recommendation
- **THEN** Home closes it and the owner keeps using Home as before

#### Scenario: An owner turns on the tenant lock with a passkey and no authenticator app

- **WHEN** an owner with a passkey and no authenticator app turns on the tenant lock
- **THEN** Home recommends the authenticator app and says that it also works where a passkey cannot

#### Scenario: An owner who has both

- **WHEN** an owner with a passkey and an authenticator app turns on the tenant lock
- **THEN** Home shows no recommendation

### Requirement: Home manages passkeys, the authenticator app and codes

Home SHALL list each passkey with its name, "Synced" or "This device only", and the dates it was added and last used, with "Rename" and "Remove". Home SHALL offer "Add a passkey", "Add a security key", adding or removing the authenticator app, replacing the recovery code and adding or removing the contact code. One query SHALL load the list and a locked authenticator app. Before the first factor is saved, Home SHALL say that losing every factor and every code loses the account.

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
- **AND** Home says that losing every factor and every code loses the account, with or without the tenant lock, then shows the recovery code to save

#### Scenario: After a recovery

- **WHEN** an owner adds a factor after a recovery
- **THEN** Home lists the apps that the recovery disconnected and how to connect each again, until the owner acknowledges the list

#### Scenario: A locked authenticator app

- **WHEN** the account's authenticator app is locked after 100 consecutive misses
- **THEN** Home shows it as locked and offers to remove it after a passkey check

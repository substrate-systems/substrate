## Why

Change `add-sign-in-passkeys` lets an owner add passkeys, an authenticator app and recovery codes. It offers no way back for an owner who loses every passkey, the app and every code: that owner loses the sign-in account, because no operator path removes a factor (its decision 7). The owner decided that a later change should offer a reset without the operator, after a notified wait that anything the owner still holds cancels, and only for accounts without the tenant lock.

## What Changes

- **A notified reset after seven days.** From the second step or the recovery view, after a correct emailed code, a person can ask to reset how the account signs in. The account stays as it is for seven days. Then, for seven more days, a person who passes a fresh emailed code can finish the reset; after that it expires. Finishing removes every passkey, the authenticator app and every code, ends every owner session and disconnects every assistant app. The account is then an account without a factor, which signs in with the emailed code alone.
- **Anything the owner holds cancels it.** During the wait, a sign-in or check with a passkey, the authenticator app, or a recovery or contact code cancels the reset at once, enforced by the database — Home's waiting card offers a factor check, which cancels by trigger, and shows the waiting reset with its due time, and a cancelled one with when it was asked for and how it ended — or the cancel page that the reset email names: the account's email plus a proof, two consecutive app codes or a code-key signature. Home also shows the block an owner-proved cancel sets — with "Allow a reset again" for a session with a fresh factor check. The mailbox alone cancels nothing. A mailbox holder can neither lock the owner out of cancelling nor touch the account's code-miss budget or the app's lock, though one on the owner's own network who knows the account email can spend both of that network's cancel-page tries for the owner's address — the owner then cancels from another network or by a passkey sign-in on Home. The cancel-page lanes key on the network plus the typed address — IPv6 per /48 prefix, IPv4 per address.
- **Notices on three channels.** The owner is told when a reset starts, a day before it is due, when it is due, and when it is cancelled, expires or finishes: by email, on Home, and in the replies of every connected assistant while the reset waits. The assistant notice reuses the gateway's per-request notice header with a new kind, so an owner who works only through assistants also hears about it.
- **Only without the tenant lock.** An account whose tenant lock is on cannot start or finish a reset, because its memory is wrapped under the factors and codes that the owner lost. Until the keys side supplies its real records, every reset is refused — the reset cannot be switched on at all, so a lost-everything owner keeps losing the account in the meantime. The gate exists because a finish under an unknown lock state could revoke the factors that wrap the memory, which cannot be undone, and this repository cannot read the lock until the keys side provides it.
- **Bounded.** An account holds at most one waiting reset. After the owner cancels one with a factor or a code, no new one can start until the account email changes, an owner allows it again on Home, or 180 days pass — about two attempts a year at the cap — and the notice tells the owner to change the account email; securing the mailbox alone does not lift it sooner. Starts draw the existing per-account email limits.
- **Off by default.** The setting `EXOMEM_SIGN_IN_RESET` turns the reset on — but turning it on does nothing until the keys side wires its records, which is a stated rollout gate. The owner decides when, after reading what the notices cannot reach (design, Risks).
- **Follow-ups from `add-sign-in-passkeys`.** This change also carries the client fixes that the review of PR #420 left as non-blocking.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `exomem-hosted-access`: an account without the tenant lock can be reset after a seven-day notified wait; anything the owner holds cancels it; the reset ships off. "An account with a factor needs it after the emailed code" and "Every factor change is announced to the owner" (from `add-sign-in-passkeys`) change to cover the reset.
- `exomem-home`: Home shows a waiting reset, the block an owner-proved cancel sets, and the cancelled reset; "Home manages passkeys…" names the reset in its loss warning when the reset is on.
- `exomem-service-notices`: the gateway's notice header gains the `account` kind, which tells a tenant's assistants about its waiting reset.

## Impact

- New migration `0116_exomem_sign_in_resets.sql`: the resets table with one waiting reset per account, the cancel triggers, and the new passkey revoke cause and outbox kinds.
- New: `src/lib/exomem-hosted/sign-in-reset.ts`, the reset routes under `/api/evermatter/access/reset/**`, the reset step on the sign-in page, the cancel page, Home's reset notice, six emails and their events.
- Changed: `KeysSideRecords` (a `wired` flag), the token lookup (one more index probe in its statement), the gateway's notice header, the lifecycle sweep (reset emails and events), `docs/runbooks/exomem-cloud-operations.md`. The new passkey revoke cause `reset` is announced to the keys side.
- Evermatter repository: the cell accepts the `account` notice kind and relays it as it relays maintenance and incidents. Every running cell must accept it before the setting is turned on.

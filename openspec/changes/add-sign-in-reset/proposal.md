## Why

Change `add-sign-in-passkeys` lets an owner add passkeys, an authenticator app and recovery codes. It offers no way back for an owner who loses every passkey, the app and every code: that owner loses the sign-in account, because no operator path removes a factor (its decision 9). The owner decided that a later change should offer a reset without the operator, after a notified wait that anything the owner still holds cancels, and only for accounts without the tenant lock.

## What Changes

- **A notified reset after seven days.** From the second step or the recovery view, after a correct emailed code, a person can ask to reset how the account signs in. The account stays as it is for seven days. Then, for seven more days, a person who passes a fresh emailed code can finish the reset; after that it expires. Finishing removes every passkey, the authenticator app and every code, ends every owner session and disconnects every assistant app. The account is then an account without a factor, which signs in with the emailed code alone.
- **Anything the owner holds cancels it.** During the wait, a sign-in or check with a passkey, the authenticator app, or a recovery or contact code cancels the reset at once, enforced by the database. So does "Cancel the reset" on Home, or the cancel page that the reset email links to. A mailbox holder cannot lock the owner's app or spend the budget that the owner's cancel draws.
- **Notices on three channels.** The owner is told when a reset starts, a day before it is due, when it is due, and when it is cancelled, expires or finishes: by email, on Home, and in the replies of every connected assistant while the reset waits. The assistant notice reuses the gateway's per-request notice header with a new kind, so an owner who works only through assistants also hears about it.
- **Only without the tenant lock.** An account whose tenant lock is on cannot start or finish a reset, because its memory is wrapped under the factors and codes that the owner lost. Until the keys side supplies its real records, every reset is refused.
- **Bounded.** An account holds at most one waiting reset. After the owner cancels one with a factor or a code, the account accepts no new one for 30 days, and the notice tells the owner to change the account email. Starts draw the existing per-account email limits.
- **Off by default.** The setting `EXOMEM_SIGN_IN_RESET` turns the reset on. The owner decides when, after reading what the notices cannot reach (design, Risks).
- **Follow-ups from `add-sign-in-passkeys`.** This change also carries the client fixes that the review of PR #420 left as non-blocking, and the acceptance of that change's task 9.10.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `exomem-hosted-access`: an account without the tenant lock can be reset after a seven-day notified wait; anything the owner holds cancels it; the reset ships off. "An account with a factor needs it after the emailed code" and "Every factor change is announced to the owner" (from `add-sign-in-passkeys`) change to cover the reset.
- `exomem-home`: Home shows a waiting or cancelled reset and lets the owner cancel it; "Home manages passkeys…" names the reset in its loss warning when the reset is on.
- `exomem-service-notices`: the gateway's notice header gains the `account` kind, which tells a tenant's assistants about its waiting reset.

## Impact

- New migration `0116_exomem_sign_in_resets.sql`: the resets table with one waiting reset per account, the cancel triggers, and the new passkey revoke cause and outbox kinds.
- New: `src/lib/exomem-hosted/sign-in-reset.ts`, the reset routes under `/api/evermatter/access/reset/**`, the reset step on the sign-in page, the cancel page, Home's reset notice, six emails and their events.
- Changed: `KeysSideRecords` (a `wired` flag), the second step (app misses during a reset do not lock the app), the token lookup (one more index probe in its statement), the gateway's notice header, the lifecycle sweep (reset emails and events), `docs/runbooks/exomem-cloud-operations.md`. The new passkey revoke cause `reset` is announced to the keys side.
- Evermatter repository: the cell accepts the `account` notice kind and relays it as it relays maintenance and incidents. Every running cell must accept it before the setting is turned on.

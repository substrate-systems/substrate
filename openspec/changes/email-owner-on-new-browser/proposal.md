## Why

A person does not learn today that somebody else signed in to their Evermatter: a sign-in sends them no email. A stranger who reads the mailbox can therefore read the whole memory for days unnoticed.

A person who does notice cannot end it. "Sign out" ends only the session of the browser they use, and the stranger's session lasts up to seven days.

An email at every sign-in would teach people to ignore it. An email only when the browser is new to the account reaches them in the case that matters.

## What Changes

- **Known browsers.** A browser that signs an owner in gets a random token in a cookie that stays after sign-out. The database keeps only a digest of it. The token signs nobody in and weakens no check.
- **The email.** A sign-in from a browser that the account does not know emails the owner, whatever the way in. The email names the kind of browser and the time, and says what to do if it was somebody else. It has one version for every account.
- **Sign out everywhere.** Settings in Home gets one action that ends every session of the account, this browser's too. It also ends what could still open one: unused codes, second steps in progress, unused app approvals and a pending change of the email address. Connected apps stay, and the screen points to them.
- **No wave at the release.** An account's first known browser sends no email. A browser that is signed in at the release becomes known at its next visit to Home.
- **Limits.** An account gets at most three of these emails in 24 hours and ten in 30 days.
- The sign-in never waits for the email and never fails because of it.
- All of it is on for everyone from the release, without a switch.

### What the controls prevent, and what they cost

- The limits keep the mailbox of a person who clears cookies at every visit from filling up, and stop an attacker from flooding it. When a limit holds back an email about a real stranger, the owner pays: they hear of it in the next email.
- The confirmation before "Sign out everywhere" prevents an accidental press. It costs one more press. Without it, the person would sign in again on every device.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `exomem-hosted-access`: an account knows its browsers, a sign-in from a new one emails the owner, and an owner can sign out everywhere.

## Impact

- A migration: the table `exomem_known_browsers`, the column `exomem_tenants.browsers_known_since`, and the kind `new_browser_sign_in` in `exomem_email_outbox_kind_check`.
- New modules in `src/lib/exomem-hosted`: `known-browsers.ts` and `sign-out-everywhere.ts`. The second replaces `revokeTenantSessions` in `db.ts`, which nothing calls.
- The seven places that insert an owner session: `db.ts`, `second-step.ts`, `passkeys.ts`, `sign-in-factor-state.ts`, `sign-in-reset.ts` and two in `cloud-admission.ts`. The routes that answer them set the cookie.
- `recovery.ts` and `sign-in-reset.ts` forget the other browsers. `cloud-deletion-finish.ts` and `sign-in-factor-retention.ts` delete rows.
- A route for "Sign out everywhere", and the account route for browsers that are signed in at the release.
- In `src/app/exomem/home`: `home-account.tsx`, `home-settings.tsx`, `home-api.ts` and `home-actions.ts`.
- `email-outbox.ts`, a new email template, and its sample on the preview page.
- `bowser` becomes a direct dependency. The lockfile already holds it through the AWS SDK, so nothing new is installed.
- The privacy page, the operations runbook, and the daily sign-in proof, which skips the new email.

Not in this change: a list of known browsers in Home.

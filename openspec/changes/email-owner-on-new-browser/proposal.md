## Why

A person does not learn today that somebody else signed in to their Evermatter: a sign-in sends them no email. A stranger who reads the mailbox can therefore read the whole memory for days unnoticed.

A person who does notice cannot end it. "Sign out" ends only the session of the browser they use, and the stranger's session lasts up to seven days.

An email at every sign-in would teach people to ignore it. An email only when we do not recognise the browser reaches them in the case that matters.

## What Changes

- **Recorded browsers.** A browser that signs an owner in gets a random token in a cookie that stays after sign-out. The database keeps only a digest of it. The token signs nobody in and weakens no check.
- **The email.** A sign-in from a browser that is not recorded emails the owner, whatever the way in. The email names the kind of browser and the time, and says what to do if it was somebody else.
- **Sign out everywhere.** Settings in Home gets one action that ends every session of the account, this browser's too. It also ends what could still open one: unused codes, second steps in progress, unused app approvals and a pending change of the email address. Connected apps stay, and the screen points to them.
- **Few silent sign-ins.** The sign-in that opens an account, or a deleted one again, sends no email. Nor does a browser that proves, with a cookie it already holds, that it signed in to this account before the release. An owner whose browser cannot prove it gets the email once.
- **A limit that hides nobody.** An account gets at most three of these emails in 24 hours at one address. A further new browser is told of in one more email as soon as that limit allows it.
- The sign-in never waits for the email and never fails because of it.
- All of it is on for everyone from the release, without a switch.

### What the controls prevent, and what they cost

- The limit keeps the mailbox of a person who clears cookies at every visit from filling up, and stops an attacker from flooding it. When it holds back a real stranger, the owner hears of it up to a day later.
- The confirmation before "Sign out everywhere" prevents an accidental press, and shows the address that the next code goes to. It costs one more press. Without it, the person would sign in again on every device.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `exomem-hosted-access`: an account has recorded browsers, a sign-in from another one emails the owner, and an owner can sign out everywhere.

## Impact

- A migration: the table `exomem_recorded_browsers`, the column `exomem_tenants.device_cookie_counts_until`, and the kind `new_browser_sign_in` in `exomem_email_outbox_kind_check`.
- New modules in `src/lib/exomem-hosted`: `recorded-browsers.ts`, `browser-name.ts` and `sign-out-everywhere.ts`, with a route for the last one.
- The seven places that insert an owner session: `db.ts`, `second-step.ts`, `passkeys.ts`, `sign-in-factor-state.ts`, `sign-in-reset.ts` and two in `cloud-admission.ts`. The routes that answer them set the cookie.
- `recovery.ts` and `sign-in-reset.ts` forget the other browsers. `cloud-deletion-finish.ts` and `sign-in-factor-retention.ts` delete rows.
- `revokeTenantSessions`, `rotateExomemSessionAtomic` and `rotateResolvedSession` go: nothing calls them.
- In `src/app/exomem/home`: `home-account.tsx`, `home-settings.tsx`, `home-api.ts` and `home-actions.ts`. In `home-apps.tsx`, a double click on "Disconnect" no longer skips its question.
- `email-outbox.ts`, a new email template, and its samples on the preview page.
- `bowser` becomes a direct dependency. The lockfile already holds it through the AWS SDK, so nothing new is installed.
- The privacy page, the operations runbook, and the daily sign-in proof, which skips the new email while it waits for a code and then waits for it.

Not in this change: a list of recorded browsers in Home.

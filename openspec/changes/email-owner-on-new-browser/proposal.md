## Why

A person does not learn today that somebody else signed in to their Evermatter. An account gets an email when a passkey, an authenticator app or a code changes, and when a reset or a recovery runs. A plain sign-in with the emailed code or an existing passkey sends nothing. A stranger with access to the mailbox can therefore read the whole memory for days unnoticed.

An email at every sign-in would bother everyone and teach them to ignore it. An email only when the browser is new to the account reaches the person in the case that matters.

## What Changes

- A browser that signs an owner in gets a random token of its own in a cookie that stays after sign-out. The database keeps only a digest of the token and the account together. The token signs nobody in and weakens no check.
- A sign-in from a browser that the account does not know emails the owner. This covers every way in that starts an owner session: the emailed code, the second step, a passkey, an invitation, and the end of a recovery or a reset.
- The email says what kind of browser signed in and when, and what to do if it was somebody else. It names only steps that the product offers. It holds no network address, place, sign-in code or anything from the memory.
- No wave of emails at the release. An account's first known browser sends no email. A browser that is signed in at the release becomes known at its next visit to Home.
- At most three of these emails go out per account in 24 hours, and ten in 30 days. The email that reaches a limit says so, and the next one counts what was held back.
- A recovery and a finished reset forget the account's other browsers, so a stranger's browser is new again.
- The sign-in never waits for the email and never fails because of it.
- It is on for everyone from the release, without a switch.

### What the limit prevents, and what it costs

The limit keeps the mailbox of a person who clears cookies at every visit from filling up, and stops an attacker from using us to flood it. When it holds back an email about a real stranger, that person hears later, in the next email. They pay for it. This takes three or ten new browsers first, and the person was told that the emails pause.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `exomem-hosted-access`: an account knows the browsers that signed in to it, and a sign-in from a new one emails the owner.

## Impact

- A migration: the table `exomem_known_browsers`, the column `exomem_tenants.browsers_known_since`, and the kind `new_browser_sign_in` in `exomem_email_outbox_kind_check`.
- A new module `src/lib/exomem-hosted/known-browsers.ts`.
- The seven places that insert an owner session: `db.ts`, `second-step.ts`, `passkeys.ts`, `sign-in-factor-state.ts`, `sign-in-reset.ts` and two in `cloud-admission.ts`. The routes that answer them set the cookie.
- `recovery.ts` and `sign-in-reset.ts` forget the other browsers.
- `src/app/api/exomem/account/route.ts`, for browsers that are signed in at the release.
- `email-outbox.ts`, a new template in `src/lib/email-templates`, and its sample in `src/app/exomem/email-preview`.
- `cloud-deletion-finish.ts` and `sign-in-factor-retention.ts`, which delete the rows.
- `bowser` becomes a direct dependency. The lockfile already holds it through the AWS SDK, so nothing new is installed.
- The privacy page and the operations runbook. The daily sign-in proof in `e2e/production-sign-in` skips the new email when it looks for a code.

Not in this change: a list of known browsers in Home, and a "Sign out other browsers" action. The product has no such action today; the design names the steps that end a stranger's session instead.

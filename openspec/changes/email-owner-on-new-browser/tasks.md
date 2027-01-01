## 1. Storage

- [x] 1.1 Add the migration with the next free number: `exomem_recorded_browsers`, `exomem_tenants.device_cookie_counts_until` and the kind `new_browser_sign_in` in the outbox check. Check the open pull requests for the number first.
- [x] 1.2 Add `recorded-browsers.ts`: the cookie, the digest, the check at a sign-in with its savepoint, the limit, and the function that forgets the other browsers.
- [x] 1.3 Delete the rows at the end of an account deletion. Prune rows without a sign-in for 400 days in the reconcile job.
- [ ] 1.4 PostgreSQL tests: a new account silent, an unpaid account told, recorded browser silent, device cookie before and after the release and from before a recovery, new browser queues one email, two sign-ins at once, the limit and its further email, a failed email, 50 browsers, prune, deletion.

## 2. Sign-in

- [x] 2.1 Call the check at all seven inserts and set the cookie in the routes that answer them. Pass the time zone from before the sign-in.
- [ ] 2.2 One PostgreSQL test per way in, and one that fails when a new owner-session insert skips the check.
- [ ] 2.3 Tests: an error in the check leaves the sign-in intact and sends the email at the next one; reviewer sign-in, app connection and sign-out add no email; sign-out keeps the cookie.
- [ ] 2.4 Forget the other browsers in a recovery and in a finished reset, with a test for each.

## 3. Sign out everywhere

- [x] 3.1 Add `sign-out-everywhere.ts` and its route. Share the end of sessions and approvals with the first factor. Remove `revokeTenantSessions`, `rotateExomemSessionAtomic` and `rotateResolvedSession`.
- [ ] 3.2 PostgreSQL tests: every item of design section 6 ends, also one that runs at the same moment; connected apps and other accounts stay as they were; an error ends nothing.
- [x] 3.3 Route tests: a missing CSRF value, another origin, a dead session and a reviewer are refused. The answer clears the session cookies, keeps the sign-in device cookie and sets a new recorded-browser token.
- [ ] 3.4 Tests: the stranger's browser and a copy of the former token send the email again, the asking browser does not, and the limit still counts.
- [x] 3.5 Add the row to Settings in the four files of Home that the proposal names, with the states of design section 6. Check the keyboard, the focus, a phone's width and both colour schemes.

## 4. Email

- [x] 4.1 Add `bowser` as a direct dependency and the function that names a browser. Tests: common browsers, an empty and a very long User-Agent, and one that holds a sentence with an address.
- [x] 4.2 Add the kind and its template: the steps, the line for a factor, the unknown browser, the further email, and the time with its offset.
- [x] 4.3 Add samples to the email preview page and check them at a phone's width in both colour schemes.

## 5. Texts and proof

- [x] 5.1 Put the words of design section 8 on the privacy page, with its revision date as one constant, in the same release as the email.
- [x] 5.2 Add the email, the limit, "Sign out everywhere" and the undo, with what to do if it lasts, to the operations runbook.
- [x] 5.3 Let the daily sign-in proof skip this email when it waits for a code, and wait for it after the sign-in.

## 6. Release

- [ ] 6.1 At the live site, sign in to the test account from a new browser, then follow the email's steps to the end. Write down the date, when the email arrived and what each step did.
- [ ] 6.2 400 days after the release, remove the rule for the sign-in device cookie and its column.
- [ ] 6.3 Archive the change.

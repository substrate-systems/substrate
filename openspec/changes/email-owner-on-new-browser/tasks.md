## 1. Storage

- [ ] 1.1 Add the migration with the next free number: `exomem_known_browsers`, `exomem_tenants.browsers_known_since` and the kind `new_browser_sign_in` in the outbox check. Check the open pull requests for the number first.
- [ ] 1.2 Add `known-browsers.ts`: the cookie, the digest, the check at a sign-in with its savepoint, the limits, and the function that forgets the other browsers.
- [ ] 1.3 Delete the rows at the end of an account deletion and empty the column. Prune rows without a sign-in for 400 days in the reconcile job.
- [ ] 1.4 PostgreSQL tests: first browser silent, known browser silent, new browser queues one email, two sign-ins at once, both limits and the count after a pause, 50 browsers, prune, deletion.

## 2. Sign-in

- [ ] 2.1 Call the check at all seven inserts and set the cookie in the routes that answer them. Pass the time zone from before the sign-in.
- [ ] 2.2 One PostgreSQL test per way in, and one that fails when a new owner-session insert skips the check.
- [ ] 2.3 Tests: an error in the check leaves the sign-in intact and sends the email at the next one; reviewer sign-in, app connection and sign-out add no email; sign-out keeps the cookie.
- [ ] 2.4 Forget the other browsers in a recovery and in a finished reset, with a test for each.
- [ ] 2.5 Make a browser that is signed in at the release known in the account route. Tests: an older session, a newer session without the cookie, and no write when the cookie is present.

## 3. Sign out everywhere

- [ ] 3.1 Add `sign-out-everywhere.ts` and its route. Share the end of sessions and approvals with the first factor. Remove `revokeTenantSessions`.
- [ ] 3.2 PostgreSQL tests: every item of design section 6 ends, also one that runs at the same moment; connected apps and other accounts stay as they were; an error ends nothing.
- [ ] 3.3 Route tests: a missing CSRF value, another origin, a dead session and a reviewer are refused; the answer clears the session cookies and keeps the known-browser cookie.
- [ ] 3.4 Tests: the stranger's browser sends the email again, the asking browser does not, and the limits still count.
- [ ] 3.5 Add the row to Settings in the four files of Home that the proposal names, with the states of design section 6. Check the keyboard, the focus, a phone's width and both colour schemes.

## 4. Email

- [ ] 4.1 Add `bowser` as a direct dependency and the function that names a browser. Tests: common browsers, an empty and a very long User-Agent, and one that holds a sentence with an address.
- [ ] 4.2 Add the kind and its template: the steps, the unknown browser, the limit lines, the count after a pause, and the time with its offset.
- [ ] 4.3 Add samples to the email preview page and check them at a phone's width in both colour schemes.

## 5. Texts and proof

- [ ] 5.1 Put the words of design section 9 on the privacy page, with its revision date, in the same release as the email.
- [ ] 5.2 Add the email, the limits, "Sign out everywhere" and the undo to the operations runbook.
- [ ] 5.3 Let the daily sign-in proof skip this email when it waits for a code.

## 6. Release

- [ ] 6.1 At the live site, sign in to the test account from a new browser, then follow the email's steps to the end. Write down the date, when the email arrived and what each step did.
- [ ] 6.2 Eight days after the release, remove the path for browsers that were signed in at the release.
- [ ] 6.3 Archive the change.

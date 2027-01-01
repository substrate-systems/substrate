## 1. Storage

- [ ] 1.1 Add the migration with the next free number: `exomem_known_browsers`, `exomem_tenants.browsers_known_since` and the kind `new_browser_sign_in` in the outbox check. Check the open pull requests for the number first.
- [ ] 1.2 Add `known-browsers.ts`: the cookie, the digest, the check at a sign-in with its savepoint, the limits, and the function that forgets the other browsers.
- [ ] 1.3 Delete the rows at the end of an account deletion and empty the column. Prune rows that are older than 400 days in the reconcile job.
- [ ] 1.4 PostgreSQL tests: first browser silent, known browser silent, new browser queues one email, two sign-ins at once, both limits and the count after a pause, 50 browsers, prune, deletion.

## 2. Sign-in

- [ ] 2.1 Call the check at all seven inserts and set the cookie in the routes that answer them. Pass the time zone from before the sign-in.
- [ ] 2.2 One PostgreSQL test per way in, and one that fails when a new owner-session insert skips the check.
- [ ] 2.3 Tests: an error in the check leaves the sign-in intact and sends the email at the next one; reviewer sign-in, app connection and sign-out add no email; sign-out keeps the cookie.
- [ ] 2.4 Forget the other browsers in a recovery and in a finished reset, with a test for each.
- [ ] 2.5 Make a browser that is signed in at the release known in the account route. Tests: an older session, a newer session without the cookie, and no write when the cookie is present.

## 3. Email

- [ ] 3.1 Add `bowser` as a direct dependency and the function that names a browser. Tests: common browsers, an empty and a very long User-Agent, and one that holds a sentence with an address.
- [ ] 3.2 Add the kind and its template: the three remedies, the unknown browser, the limit lines, the count after a pause, and the time with its offset.
- [ ] 3.3 Check that an account under the tenant lock always has a recovery code. If not, give it a text whose steps work there.
- [ ] 3.4 Add samples to the email preview page and check them at phone width in both colour schemes.

## 4. Texts and proof

- [ ] 4.1 Change the privacy page for the cookie and the stored digest, with its revision date.
- [ ] 4.2 Add the email, the limits and the undo to the operations runbook.
- [ ] 4.3 Let the daily sign-in proof skip this email when it waits for a code.

## 5. Release

- [ ] 5.1 Confirm that passkeys are switched on in production, because the email names that step.
- [ ] 5.2 Sign in to the test account from a new browser at the live site. Write down the date, when the email arrived and what it said.
- [ ] 5.3 Eight days after the release, remove the path for browsers that were signed in at the release.
- [ ] 5.4 Archive the change.

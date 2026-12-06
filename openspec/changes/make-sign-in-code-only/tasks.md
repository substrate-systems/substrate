## 1. Emails carry the code and no link

- [x] 1.1 Render the owner sign-in email with the code and no link, and drop the public origin from its delivery
- [x] 1.2 Render the start email and the invitation-waiting email with the code and no link
- [x] 1.3 Give every code email one subject from `signInCodeSubject`
- [x] 1.4 Say "sign-in codes" in the email-change page, the Home account card and the email-change confirmation email
- [x] 1.5 Keep only the owner token's digest in the queued sign-in email, and accept a queued row that still holds a token
- [x] 1.6 Print the code's deadline in the start and invitation-waiting emails, and expire their outbox rows with the code. Send no code email with under a minute left or a replaced code; fail such a start row and revoke its start link

## 2. Remove the link-redeem path

- [x] 2.1 Delete `magic-link/redeem`, `magic-link/recover`, the recovery page, `redeemMagicLink`, the email-confirmation branch of `redeemMagicAccessTokenAtomic` and its error code
- [x] 2.2 Keep the start route's receipt for the browser limit and the kept challenge; drop its resend option
- [x] 2.3 Take a link token from an older email out of the sign-in page's address bar, redeem nothing, and point to the code in that email
- [x] 2.4 Delete the tests that only protected the link path; update the tests that read a link from an email

## 3. New-person codes have their own credentials

- [x] 3.1 Add `exomem_invite_codes` (migration 0110) and issue one code per start request that an email answers, bound to the asking browser and ending with its challenge
- [x] 3.2 Stop replacing an invitation's token on a start request; move the window's code, with the new browser's deadline, to a repeating browser
- [x] 3.3 Count and compare new-person codes against the code table, and prune expired codes in the delivery job
- [x] 3.4 Delete the tests that only protected the token rotation; prove that a stranger's request leaves the invitation link working

## 4. Failure budgets

- [x] 4.1 Set a signed device cookie at each sign-in and clear it at sign-out; let a known browser spend only its own failure and start budgets; keep the account, email and network address budgets for every other browser
- [x] 4.2 Add the operator's sign-in unlock route, clearing every budget that holds a person's sign-in shut, and its runbook entry
- [x] 4.3 Name support in the code step once codes from two of the tab's emails were refused
- [x] 4.4 Replace only the same browser's earlier codes on a new code, and keep unknown browsers' codes to three per account (migration 0111)

## 5. The code step

- [x] 5.1 Add `CodeSlots` (six slots over one native input) to the shared library and the design-system showcase
- [x] 5.2 Send the code on the sixth digit; clear a refused code; derive "expired" and "too many tries" on the page
- [x] 5.3 Draw the sender, the address with Change, the app's name in the heading and the spam line after a minute; keep every line true for every outcome
- [x] 5.4 Let a step's own field take the focus before its heading when the step opens (`JourneyPage`); move the focus to "Send again" when the field locks
- [x] 5.5 Keep the step in sessionStorage so a reload opens it again while the code works
- [x] 5.6 Check every state at 1440 × 900 and 390 × 844, light and dark, in a real browser, with keyboard, screen-reader name and description, live region and reduced motion

## 6. Proof

- [x] 6.1 Unit: the sign-in email holds neither the token nor a sign-in path; the code step sends on the sixth digit, clears a refusal, stops after five, moves the focus, refuses to send after expiry, and opens again after a reload
- [x] 6.2 Local PostgreSQL runs of `new-person-code`, `sign-in-code`, `capacity-postgres`, `friend-invites-postgres`, `email-delivery-postgres` and `postgres`
- [ ] 6.3 Run the journey suite in CI on the merge commit and record the run
- [ ] 6.4 Run the PostgreSQL integration suites in CI on the merge commit and record the run

## 7. Delivery

- [ ] 7.1 Put the proposal and design in front of a blind critic and resolve its findings (two rounds resolved; the device-cookie budgets need a recheck)
- [ ] 7.2 Archive this change with `openspec archive` only after `launch-exomem-cloud-web`, `end-silent-sign-in` and `ready-every-assistant` are archived. Those changes add or modify requirements that this change removes or modifies; archived before them, this change's text would be overwritten. Until all three are archived, this change stays active even when every other task is done.

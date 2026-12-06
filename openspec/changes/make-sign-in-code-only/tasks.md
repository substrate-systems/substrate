## 1. Emails carry the code and no link

- [x] 1.1 Render the owner sign-in email with the code and no link, and drop the public origin from its delivery
- [x] 1.2 Render the start email and the invitation-waiting email with the code and no link when a browser asked; keep the link for a row without browser proof
- [x] 1.3 Give every code email one subject from `signInCodeSubject`, which the code step also draws
- [x] 1.4 Say "sign-in codes" in the email-change page, the Home account card and the email-change confirmation email

## 2. Remove the link-redeem path

- [x] 2.1 Delete `magic-link/redeem`, `magic-link/recover`, the recovery page, `redeemMagicLink`, the email-confirmation branch of `redeemMagicAccessTokenAtomic` and its error code
- [x] 2.2 Keep the start route's receipt for the browser limit and the kept challenge; drop its resend option
- [x] 2.3 Take a link token from an older email out of the sign-in page's address bar, redeem nothing, and show one line that asks for the email
- [x] 2.4 Delete the tests that only protected the link path; update the tests that read a link from an email

## 3. The code step

- [x] 3.1 Add `CodeSlots` (six slots over one native input) to the shared library and the design-system showcase
- [x] 3.2 Send the code on the sixth digit; clear a refused code; derive "expired" and "too many tries" on the page
- [x] 3.3 Draw the email as an inbox lists it, the address with Change, the app's name in the heading and the spam line after a minute
- [x] 3.4 Let a step's own field take the focus before its heading when the step opens (`JourneyPage`)
- [x] 3.5 Check every state at 1440 × 900 and 390 × 844, light and dark, in a real browser, with keyboard, screen-reader name, live region and reduced motion

## 4. Proof

- [x] 4.1 Unit: the sign-in email holds neither the token nor a sign-in path; the code step sends on the sixth digit, clears a refusal, stops after five and refuses to send after expiry
- [ ] 4.2 Run the journey suite in CI and record the result
- [ ] 4.3 Run the PostgreSQL integration suites in CI (`new-person-code`, `postgres`, `access-recovery`, `sign-in-code`) and record the result

## 5. Delivery

- [ ] 5.1 Put the proposal and design in front of a blind critic and resolve its findings
- [ ] 5.2 After merge and release, archive this change with `openspec archive`, after `launch-exomem-cloud-web`, `end-silent-sign-in` and `ready-every-assistant`, whose requirements it removes and replaces

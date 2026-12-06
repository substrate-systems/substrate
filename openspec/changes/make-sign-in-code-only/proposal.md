## Why

Evermatter Cloud has two ways in from one email: a six-digit code and a link. Both sign in the same browser session, and each has costs that the other does not.

1. A link opens in the mail app's own browser or the default browser, not in the window that asked. When an assistant's OAuth sign-in window asked, the link signs in the wrong browser and the assistant's request stays unfinished. The code already exists for this case (change `ready-every-assistant`).
2. A mail scanner can open a link before the person does. The page asks for a press before it redeems, but the link then needs a second path, "confirm your email in another browser", with its own recovery page and its own failure states.
3. Two ways in mean two sets of words on the waiting page and in the email, and two sets of failure states to explain.

The code alone covers every case that the link covers in the browser that asked. A person in another browser asks again there.

The link also covered three things that the code did not, and this change gives each a replacement: a way in while the code's failure budget was spent, an operator invitation that a stranger's start request could not strand, and a step that a reload did not lose.

## What Changes

- Sign-in is by emailed code only. The owner sign-in email (01), the start email (01w) and the invitation-waiting email carry the code and no link. Each puts the code first in its subject, as `482913 is your Evermatter code`, and the start and invitation-waiting emails print the time the code stops working.
- An email that no browser asked for keeps its link: an operator, friend or covered invitation, a place-opened email, and their reminders. A code works only in the window that asked for it, so these emails cannot carry one. Their link opens the invitation page, which redeems only after the person presses its button.
- A start request never replaces an invitation's token. Each start request that a start or invitation-waiting email answers gets a code from a credential of its own (`exomem_invite_codes`, migration 0110), bound to the browser that asked and ending with that browser's challenge. A stranger who submits an invited address gets a code only their browser can use, sent only to the invited address, and the link in the invitation email keeps working.
- A code email still queued when its code has less than a minute left is not sent. A start email in that state fails and revokes its start link, so its Cloud place returns.
- The owner sign-in email's queue holds no token: the code is derived at send from the stored digest.
- The link-redeem route `POST /api/exomem/access/magic-link/redeem`, its "confirm your email in another browser" path, the recovery page for an expired or used link and its resend route `POST /api/exomem/access/magic-link/recover` are removed. The sign-in page takes a link token from an older email out of the address bar, redeems nothing, and points to the code in that same email.
- The code's safeguards stay: five tries per code, single use, expiry, superseding by a newer email to the same browser, and acceptance only in the browser that asked. The budgets change so that a stranger on another network cannot lock out a browser that holds a valid device cookie for the account:
  - each sign-in sets a signed device cookie bound to the account, for 400 days, renewed at every sign-in and cleared at sign-out;
  - a start request from such a browser draws its own per-address budget; a new code replaces only the earlier codes of the same browser, so a request from another browser voids no code;
  - a miss from such a browser spends only its own budget, 20 a day;
  - a miss from any other browser spends the account's budget (a new person's: the email address's), 20 a day, and the network address's, 50 an hour; each try takes its units before its code is compared, so parallel tries cannot pass them, and a stranger's guessing is bounded at about 0.7 % a year per account;
  - the operator can clear every budget that holds one person's sign-in shut (`POST /api/exomem/admin/sign-in-unlock`, runbook "Unlock sign-in codes"), and the code step names support once codes from two emails were refused;
  - the unlock does not restore access against a determined automated stranger, who can spend the budgets again right after it: a browser without a valid device cookie may then never get a working code, and the way in is a browser that holds one. Half of this residual is new: the address's start budget gated link sign-in too, but a link bypassed the account's failure budget, so holding new browsers out took about 5 bot-check solves an hour and now takes 4 start requests and 20 wrong codes a day. In exchange, browsers that hold a valid device cookie can no longer be held out at all.
- The code step is redrawn, code first:
  - six slots over one native text input (`autocomplete="one-time-code"`, `inputmode="numeric"`), so typing, paste, phone autofill and screen readers meet one field;
  - the step sends the code when the sixth digit lands, with no button;
  - the heading is "Check your email", or "Check your email to connect Claude" for an assistant's sign-in, and above the slots the sender as an inbox lists it; both are true whatever the email says;
  - under the slots, one line: what the field takes while it is empty, then the outcome; it is the field's description for screen readers;
  - the address with Change, and a minute after the send, a quiet line that says to look in spam;
  - a wrong code clears the slots and offers a new one; an expired code and the fifth refusal each lock the field, and "Send again" becomes the main action and takes the focus;
  - a reload opens the step again while the code works, with the address and the tries already spent (sessionStorage).
- The page derives "expired" and "too many tries" from facts it already holds: when it sent the request, and how many of its own tries were refused. The server keeps one refusal for every cause.

## Capabilities

### Modified Capabilities

- `exomem-hosted-access`: sign-in emails carry a code and no link; the link-redeem path and the recovery page are removed; new-person codes have their own credentials; a browser that holds a valid device cookie has its own budgets, with an operator unlock; the code step's behaviour is specified. The requirements that changes `launch-exomem-cloud-web`, `end-silent-sign-in` and `ready-every-assistant` add or modify about sign-in links, start links and their emails are removed or modified here.
- `exomem-hosted-mcp-oauth`: "Login Reuses Invite And Magic-Link Identity Without Setup" resumes through the sign-in code.
- `exomem-account-email`: a confirmed new address receives future sign-in codes.
- Wording in two unarchived deltas is corrected in place: the consent page's sign-in returns "after the emailed code" (`route-connector-consent-by-account-state`), and the scenario "A sign-in link" is dropped from `evermatter-public-hosts` (`move-cloud-to-evermatter-hosts`), because no sign-in email carries a link to a host.

## Impact

- `migrations/0110_exomem_invite_codes.sql` (new table; the 0108 columns on `exomem_invites` are no longer used)
- `src/lib/email-templates/exomem-access.ts`, `src/lib/exomem-hosted/access-delivery.ts`, `email-outbox.ts`, `self-serve-admission.ts`
- `src/lib/exomem-hosted/access.ts`, `db.ts`, `access-recovery.ts`, `errors.ts`, `rate-limit.ts`
- The code route and the two invitation redeem routes set the device cookie; the start route reads it; sign-out clears it
- New: `migrations/0111_exomem_sign_in_token_device.sql`, `src/lib/exomem-hosted/sign-in-device.ts`, `src/lib/exomem-hosted/sign-in-unlock.ts`, `src/app/api/exomem/admin/sign-in-unlock/route.ts`
- Removed: `src/app/api/exomem/access/magic-link/redeem/route.ts`, `src/app/api/exomem/access/magic-link/recover/route.ts`, `src/app/exomem/sign-in/recovery.tsx`
- `src/components/exomem/CodeSlots.tsx` (new shared component), `src/app/exomem/_journey/` (code step, copy, `code-step-store.ts`), `src/app/exomem/sign-in/sign-in-client.tsx`
- Owner-facing copy that said "sign-in links": the email-change page, the Home account card and the email-change confirmation email
- `docs/runbooks/exomem-cloud-operations.md`
- No new configuration.

## Why

Evermatter Cloud has two ways in from one email: a six-digit code and a link. Both sign in the same browser session, and each has costs that the other does not.

1. A link opens in the mail app's own browser or the default browser, not in the window that asked. When an assistant's OAuth sign-in window asked, the link signs in the wrong browser and the assistant's request stays unfinished. The code already exists for this case (change `ready-every-assistant`).
2. A mail scanner can open a link before the person does. The page asks for a press before it redeems, but the link then needs a second path, "confirm your email in another browser", with its own recovery page and its own failure states.
3. Two ways in mean two sets of words on the waiting page and in the email, and two sets of failure states to explain.

The code alone covers every case that the link covers in the browser that asked. A person in another browser asks again there.

## What Changes

- Sign-in is by emailed code only. The owner sign-in email (01), the start email (01w) and the invitation-waiting email carry the code and no link. Each puts the code first in its subject, as `482913 is your Evermatter code`, so a notification shows it and phone keyboards can offer it.
- An email that no browser asked for keeps its link: an operator, friend or covered invitation, a place-opened email, and a start or invitation row without browser proof. A code works only in the window that asked for it, so these emails cannot carry one. Their link opens the invitation page, which redeems only after the person presses its button.
- The link-redeem route `POST /api/exomem/access/magic-link/redeem`, its "confirm your email in another browser" path, the recovery page for an expired or used link and its resend route `POST /api/exomem/access/magic-link/recover` are removed. The sign-in page takes a link token from an older email out of the address bar, redeems nothing, and asks for the email with one line that says sign-in links no longer work.
- The code's safeguards stay: five tries per email, the daily failure budget per account and per new person's address, the hourly budget per network address, single use, expiry, superseding by a newer email, and acceptance only in the browser that asked.
- The code step is redrawn, code first:
  - six slots over one native text input (`autocomplete="one-time-code"`, `inputmode="numeric"`), so typing, paste, phone autofill and screen readers meet one field;
  - the step sends the code when the sixth digit lands, with no button;
  - above the slots, the email as an inbox lists it: the sender and the subject with the digits hidden;
  - under the slots, one line for the outcome, then the address with Change;
  - for an assistant's sign-in, the heading names the assistant: "Enter the code to connect Claude";
  - a minute after the send, a quiet line says to look in spam;
  - a wrong code clears the slots and says so; an expired code and the fifth refusal each say that a new email is needed, and "Send again" becomes the main action.
- The page derives "expired" and "too many tries" from facts it already holds: when it sent the request, and how many of its own tries were refused. The server keeps one refusal for every cause.

## Capabilities

### Modified Capabilities

- `exomem-hosted-access`: sign-in emails carry a code and no link; the link-redeem path is removed; the code step's behaviour is specified.

## Impact

- `src/lib/email-templates/exomem-access.ts`, `src/lib/exomem-hosted/access-delivery.ts`, `src/lib/exomem/sign-in-email.ts` (the shared subject)
- `src/lib/exomem-hosted/access.ts`, `db.ts` (the redeem takes only the browser proof), `access-recovery.ts`, `errors.ts`
- Removed: `src/app/api/exomem/access/magic-link/redeem/route.ts`, `src/app/api/exomem/access/magic-link/recover/route.ts`, `src/app/exomem/sign-in/recovery.tsx`
- `src/components/exomem/CodeSlots.tsx` (new shared component), `src/app/exomem/_journey/` (code step, copy), `src/app/exomem/sign-in/sign-in-client.tsx`
- Owner-facing copy that said "sign-in links": the email-change page, the Home account card and the email-change confirmation email
- `docs/runbooks/exomem-cloud-operations.md`
- No migration. No new configuration.

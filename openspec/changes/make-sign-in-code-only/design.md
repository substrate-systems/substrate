## Context

The facts this change rests on, with where each lives in the repository:

- An owner sign-in email (01) is queued by `queueOwnerSignInLink` in `src/lib/exomem-hosted/access.ts`. It stores a random token's digest with the requesting browser's challenge digest. The six-digit code is `signInCodeForTokenDigest(digest, purpose)` in `security.ts`: an HMAC of the digest under the control-plane key, so no code is stored.
- The token expires `OWNER_SIGN_IN_TTL_MS` (15 minutes) after the request (`src/lib/exomem/access-limits.ts`).
- The browser's challenge is the `exomem_magic_challenge` cookie. It is HTTP-only, scoped to `/api/exomem/access/magic-link` and lives `OWNER_SIGN_IN_TTL_MS` (`applyMagicLinkChallengeCookie` in `sessions.ts`). The code route refuses a request without it, so any code works only in the browser that asked, and only for 15 minutes after the request, even when the token lives longer.
- A start link lasts 48 hours (`START_LINK_TTL_MS` in `self-serve-admission.ts`). A start or invitation row stores a browser-proof digest only when a browser's start request created or rotated it (`browser_challenge_digest`, migration 0108). The outbox puts a code in the email only for such a row (`startLinkWithCode` in `email-outbox.ts`).
- The code route `POST /api/exomem/access/magic-link/code` answers one refusal (`401`, `code_refused`) for every cause and pads every answer to the start route's time floor.
- Code tries: `SIGN_IN_CODE_MAX_ATTEMPTS` is 5 per emailed token, counted before the compare. A miss takes one unit from a daily budget of 20 per account (`signInCodeFailureAccount`) or per new person's address (`signInCodeFailureEmail`), and from an hourly budget of 50 per network address (`signInCodeFailureNetwork`). A right code takes nothing (`rate-limit.ts`).
- Start requests: 5 an hour per address, 20 an hour per network address, 1 a minute per browser (`startEmail`, `startIp`, `startBrowser`), each behind a Turnstile check.
- A newer sign-in email supersedes the earlier one, and a used or superseded token refuses its code (the canonical requirement "A sign-in code finishes sign-in in the requesting window").
- Before this change, the link path had its own route (`magic-link/redeem`) with an email-confirmation branch for another browser, a recovery receipt that could name an expired or used link, and a resend route for that page (`magic-link/recover`).
- The start page's waiting step checks `/api/exomem/access/session` when it opens, when another tab announces a sign-in (`storage` event) and when the tab regains focus. It never polls on a timer.

## Decisions

### 1. The code is the only way in from a sign-in email

Every email that a browser's start request sends, and that can sign a person in, carries the code and no link: 01, 01w and the invitation-waiting email. The token stays as the stored credential, because the code is derived from its digest, but it never leaves the server. A test asserts that the sign-in email holds neither the token nor a sign-in path.

The alternative was to keep the link beside the code. It keeps two ways in, the second-browser branch, and the mail-scanner exposure, and it gives the assistant case a path that ends in the wrong browser.

### 2. An email that no browser asked for keeps its link

An operator, friend or covered invitation, a place-opened email, and a start or invitation row without browser proof are sent when no window is waiting. A code works only in the window that asked, so these emails cannot carry one. They keep their link to the invitation page, which inspects the invitation and redeems it only after the person presses its button, so a scanner that opens the link spends nothing. That page and its redeem route are unchanged.

The alternative was to make the invitation link open the start form, so that accepting sends a code to the invited address. It would add an email round trip to every invitation and drop the invitation page's own content (the inviter, the friend price) from the first view. That is a separate design question, deferred.

### 3. Remove the link-redeem path; keep no route for mail already sent

The redeem route, its email-confirmation branch, the recovery page and its resend route are removed together, with `redeemMagicLink` and the email branch of `redeemMagicAccessTokenAtomic`. No route stays for sign-in emails already sent: their link and code expire 15 minutes after the request, so at most 15 minutes of sign-in mail is stranded, and its code still works in the browser that asked.

Start and invitation-waiting emails sent before the change keep working through the invitation page's redeem route, which stays for decision 2.

A sign-in page opened with a link token from an older email takes the token out of the address bar, redeems nothing, and shows one line: "Sign-in links no longer work. Enter your email for a code." A signed-in browser goes to Home as before.

### 4. The page derives two refusal causes from facts it holds

The server keeps one refusal, so it never says whether an account exists or what state its token is in. The page still shows three different errors, from facts that only describe its own request:

- **Expired.** The browser's challenge lives 15 minutes from the send, so after that no code can work in this window. The page sets a timer from the send, and it also checks the time before it sends a code, because a phone can hold a background tab's timer past its due time.
- **Too many tries.** The server compares at most five tries of one email's code. After five refusals of its own, the page stops sending and says so.
- **Wrong code.** Any other refusal: "That code didn't work. Check the newest email."

In the first two cases the slots lock and "Send again" becomes the step's main action. A refusal whose answer never arrived says "That didn't work. Try again in a minute." and does not count as a try.

The page cannot tell a spent daily budget from a wrong code, by design.

### 5. The failure budgets stay as they are

The daily budget per account (20) and per new person's address (20) and the hourly budget per network address (50) are unchanged. Before this change, a spent budget refused codes but left the link working. Now nothing is left: while a budget is spent, the code cannot sign in that account or address.

So a stranger who knows an owner's address can request four sign-in emails (under the limit of five an hour per address, each behind Turnstile) and miss five tries on each, and hold off new sign-ins for that account for up to a day. Browsers that are signed in and assistants that are connected keep working, and each request the stranger makes sends the owner an email they did not ask for. The guessing bound stays at 20 tries a day per account, about 20 in a million.

The alternative was to scope the account budget per network address, with a higher ceiling across networks. It makes the lockout cost more networks, and it raises the daily guessing bound. This change keeps the budgets as they are; the trade is listed under Open questions.

### 6. The code step shows the email it waits for

The step had a lede that hedged ("It says what happens next"), a card with two notes, a free-text field and a Continue button. It now leads with the code:

1. The heading: "Enter the code", or "Enter the code to connect {app}" for an assistant's sign-in. The paired tiles above it already draw the assistant's glyph.
2. The email as an inbox lists it: the Evermatter mark, the sender name from `EXOMEM_SENDER`, and the subject from `signInCodeSubject` with the digits drawn as `••• •••`. The email template and the page read the same function, so the picture cannot drift from the real subject. It is a picture, hidden from screen readers.
3. Six slots in two groups of three, over one native input. The input carries the accessible name "Sign-in code", `autocomplete="one-time-code"`, `inputmode="numeric"` and takes the focus when the step opens. It keeps digits only, so a pasted "418 290" fills all six. The step sends the code when the sixth digit lands.
4. One line under the slots: "Checking…", or the error from decision 4. It is announced through the page's live region.
5. "Sent to {address}" with Change.
6. A minute after the send, "Nothing after a minute? Look in spam."
7. The inbox shortcut ("Open Gmail ↗", "Open your email app ↗") as the main action when the page knows the inbox, and "Send again" with its countdown.

Two other directions were drawn and rejected:

- **A receipt panel** under the slots, with rows for Sent to, From, For and Works until. It answered the same questions as a table, and read as administration. The time limit is in the email and in the expired state.
- **Progressive help only**: the slots and the address line, with help added as time passes. It was the cleanest, and it still left the step empty until the minute passed.

The shared component is `CodeSlots` in `src/components/exomem/`, added to the design-system showcase. The closest maintained option is the `input-otp` package, which draws slots over one input in the same way. The component here is about 300 lines with its styles, and an auth page avoids a new dependency for it.

Under reduced motion the caret does not blink, the slots do not pulse while checking, and a refused code does not shake.

### 7. The page claims a code for every address

Every address gets the same step, so the page reveals nothing about accounts. With open admission every accepted start sends a code. While admission is on the waitlist, a new address gets a waitlist email without a code; that email says what happens next, and the step's slots wait unused. This replaces the hedged lede of deviation (j).

## Risks

- **Lockout by a stranger** (decision 5). Bounded to a day, visible to the owner as unrequested emails, and blind to the stranger, who cannot tell a spent budget from a wrong code.
- **A person who opens the email in another browser** must ask again there. The code never works in a browser that did not ask, so this is the same rule the code had before; only the link's exception is gone.
- **Archive order.** Changes `launch-exomem-cloud-web`, `end-silent-sign-in` and `ready-every-assistant` modify or add requirements that this change modifies. This change archives after them, so its text is the last one applied.

## Open questions

1. Should the account budget be scoped per network address, with a higher ceiling across networks, so that a stranger's lockout costs more? It trades a higher daily guessing bound for it (decision 5).
2. Should accepting an operator or friend invitation also go through a code, so that the invitation link becomes a view only? Deferred (decision 2).

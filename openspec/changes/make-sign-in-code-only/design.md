## Context

The facts this change rests on, with where each lives in the repository:

- An owner sign-in email (01) is queued by `queueOwnerSignInLink` in `src/lib/exomem-hosted/access.ts`. It stores a random token's digest with the requesting browser's challenge digest. The six-digit code is `signInCodeForTokenDigest(digest, purpose)` in `security.ts`: an HMAC of the digest under the control-plane key, so no code is stored.
- The token expires `OWNER_SIGN_IN_TTL_MS` (15 minutes) after the request (`src/lib/exomem/access-limits.ts`).
- The browser's challenge is the `evermatter_magic_challenge` cookie. It is HTTP-only, scoped to `/api/evermatter/access/magic-link` and lives `OWNER_SIGN_IN_TTL_MS` (`applyMagicLinkChallengeCookie` in `sessions.ts`). The code route refuses a request without it, so any code works only in the browser that asked, and only for 15 minutes after the request.
- A start link lasts 48 hours (`START_LINK_TTL_MS` in `self-serve-admission.ts`) and holds a Cloud place while it lives. An operator invitation lasts up to 30 days.
- Before this change, a start request for an address with an open operator invitation replaced the invitation's token (`rotateInvitationLink`), so the link in the operator's invitation email stopped working, and bound the invitation to the requesting browser (columns `browser_challenge_digest` and `code_attempts`, migration 0108).
- The code route `POST /api/exomem/access/magic-link/code` answers one refusal (`401`, `code_refused`) for every cause and pads every answer to the start route's time floor.
- Code tries: `SIGN_IN_CODE_MAX_ATTEMPTS` is 5 per code, counted before the compare. Before this change a miss took one unit from a fixed 24-hour budget of 20 per account (`signInCodeFailureAccount`) or per new person's address (`signInCodeFailureEmail`), and from an hourly budget of 50 per network address (`signInCodeFailureNetwork`). A right code takes nothing (`rate-limit.ts`).
- Start requests: 5 an hour per address, 20 an hour per network address, 1 a minute per browser (`startEmail`, `startIp`, `startBrowser`), each behind a Turnstile check.
- `clientNetworkKey` (`oauth-http.ts`) keys a network address as the IPv4 address or the IPv6 /64.
- A sign-in code has six digits, so one try guesses it with a chance of one in a million.
- The outbox expires a row at its own `expires_at`, cancels a row whose `stillHolds` check returns nothing at claim, and retries a refused send until the row expires (`email-outbox.ts`).
- Operator routes under `/api/exomem/admin/` take `EXOMEM_ADMIN_TOKEN` through `requireRateLimitedExomemOperator` (`operator-admin.ts`).
- Before this change, the link path had its own route (`magic-link/redeem`) with an email-confirmation branch for another browser, a recovery receipt that could name an expired or used link, and a resend route for that page (`magic-link/recover`).
- The start page's waiting step checks `/api/exomem/access/session` when it opens, when another tab announces a sign-in (`storage` event) and when the tab regains focus. It never polls on a timer.

## Decisions

### 1. The code is the only way in from a sign-in email

Every email that a browser's start request sends, and that can sign a person in, carries the code and no link: 01, 01w and the invitation-waiting email. The token stays as the stored credential, because the code is derived from its digest, but it never leaves the server: the owner email's queued payload holds no token, and the delivery derives the code from the stored digest. A test asserts that the sign-in email holds neither the token nor a sign-in path.

The alternative was to keep the link beside the code. It keeps two ways in, the second-browser branch, and the mail-scanner exposure, and it gives the assistant case a path that ends in the wrong browser.

### 2. An email that no browser asked for keeps its link

An operator, friend or covered invitation, a place-opened email, and their reminders are sent when no window is waiting. A code works only in the window that asked, so these emails cannot carry one. They keep their link to the invitation page, which inspects the invitation and redeems it only after the person presses its button, so a scanner that opens the link spends nothing. That page and its redeem route are unchanged.

The alternative was to make the invitation link open the start form, so that accepting sends a code to the invited address. It would add an email round trip to every invitation and drop the invitation page's own content (the inviter, the friend price) from the first view. That is a separate design question, deferred.

### 3. Each start request gets a code credential of its own

A start request no longer replaces an invitation's token. It inserts a row in `exomem_invite_codes` (migration 0110): the invitation, the digest of a random value that never leaves the server, the asking browser's challenge digest, a try count, a deadline 15 minutes away (the challenge's lifetime) and the time its email was sent. The code is derived from that row's digest under the start or invitation label. The code route counts and compares against the newest code row of the browser's challenge, and a correct code redeems the invitation by the invitation's own token digest.

So a stranger who submits an invited address gets a code that only their browser can use, emailed only to the invited address, and the link in the operator's invitation email keeps working. The start email of a self-serve start link uses the same table, so there is one code path for new people.

A repeat request inside the same 15-minute window queues no email and lets the repeating browser use the window's code too (`exomem_invite_code_browsers`), with its tries shared and unchanged. Every browser that asked keeps the code, so a stranger's repeat request never takes it from the person's own browser, and the stranger never sees the code, which only the invited address receives. The code's deadline moves to the end of the new browser's challenge, which is the deadline that page counts down. The page cannot take the older deadline from the server instead: the start answer is the same for every address, and an earlier deadline would tell a stranger that the address holds an open invitation that someone asked about. The email's printed time is then earlier than the code's true end, by less than one window. A code works only after its email was sent, as the invitation's `delivery_state` used to ensure.

The alternative was to keep replacing the invitation's token, which is what stranded an invitation whenever a stranger asked to start for the address. The 0108 columns on `exomem_invites` stay unused until a later migration drops them; dropping them now would break a running build during the deploy.

Deploy and rollback. Migrations 0110 and 0111 only add tables, nullable columns and indexes, so the old build runs on the new schema; after a rollback it again voids every other code of the account at each request. 0111 builds its index without `CONCURRENTLY`, inside the migration's transaction, so writes to `exomem_access_tokens` wait while it builds, and its 5-second lock timeout fails the migration if the table is busy. Before deploying it, follow the runbook's "Before you deploy migration 0111": read the table's row count and pick the hour by it. Rows queued in the 15 minutes around a switch of build behave as follows, and no compatibility step is added, because each case costs at most one new request:

- **Forward.** The old build's owner rows carry a token; the new build still checks it and sends the code, which both builds derive alike. Its start rows carry a link token that no page can redeem any more: they fail with `EMAIL_CODE_DEAD` and revoke the start link, so its place returns; such a row fails the email health proof for an hour. Its invitation-waiting rows are cancelled, and the invitation's own link still works. A sign-in link already delivered gets the retired-link notice.
- **Rollback.** The old build reads an owner row without a token as invalid and fails it, and it fails start and invitation-waiting rows that carry a `codeId`. A start link so failed keeps its place until it expires (48 hours), because the old build revokes only on a refused send. Codes that the new build already sent from `exomem_invite_codes` do not work on the old build; owner codes do. Each person affected asks again.

### 4. A code email ends when its code does

The outbox row of a start or invitation-waiting email expires with its code. At claim, a row whose code has less than a minute left, or whose code a newer code for the same browser replaced, is not sent. An invitation-waiting row is cancelled, and the operator's invitation stays as it is. A start row fails and revokes its start link, so its Cloud place returns: Cloud capacity counts every address with an unrevoked invitation, and nobody can use a start link whose only code is dead. The row records `EMAIL_CODE_DEAD`, which the email health proof counts as a stall, or `EMAIL_CODE_REPLACED` when the person asked again before it went out, which it does not. A refused send is retried until then. The owner sign-in email follows the same one-minute margin (`CODE_EMAIL_MIN_LIFE_MS`). The email prints the code's deadline as a clock time, in the reader's zone or labelled UTC, instead of "for 15 minutes after you asked".

### 5. Remove the link-redeem path; keep no route for mail already sent

The redeem route, its email-confirmation branch, the recovery page and its resend route are removed together, with `redeemMagicLink` and the email branch of `redeemMagicAccessTokenAtomic`. No route stays for sign-in emails already sent: their link and code expired 15 minutes after the request, so at most 15 minutes of sign-in mail is stranded, and its code still works in the browser that asked.

Start and invitation-waiting emails sent before the change keep working through the invitation page's redeem route, which stays for decision 2.

A sign-in page opened with a link token from an older email takes the token out of the address bar, redeems nothing, and says: "Sign-in links no longer work. Type the code from that email in the window where you asked for it, or enter your email for a new one." A signed-in browser goes to Home as before.

### 6. The page derives two refusal causes from facts it holds

The server keeps one refusal, so it never says whether an account exists or what state its token is in. The page still shows three different errors, from facts that only describe its own request:

- **Expired.** The browser's challenge lives 15 minutes from the send, so after that no code can work in this window. The page sets a timer from the send, and it also checks the time before it sends a code, because a phone can hold a background tab's timer past its due time.
- **Too many tries.** The server compares at most five tries of one code. After five refusals of its own, the page stops sending and says so.
- **Wrong code.** Any other refusal: "That code didn't work. Check it, or send a new one." The page cannot know when the server's cap was reached by tries it did not count, so the line always offers a new code.

In the first two cases the field goes away, "Send again" becomes the step's main action and takes the focus. While its countdown runs the button stays focusable (`aria-disabled`) and does nothing. A refusal whose answer never arrived says "That didn't work. Try again in a minute." and does not count as a try.

### 7. A browser that holds a valid device cookie has budgets of its own

Before this change a stranger who knew an owner's address could request four sign-in emails, miss every try, and spend the account's 20 misses for the day. The link no longer covers that case, and the fixed window could be spent again each day, so it would be a lockout from every browser for as long as the stranger kept it up. The stranger had two more ways in through the start route: each start request voided every live code of the account, and five requests an hour spent the address's start budget. Keying any of these by network does not raise the cost against a stranger with Tor, proxies or a few cloud regions.

Each successful sign-in now sets a device cookie (OWASP's "device cookie" control), `evermatter_sign_in_device` in `sign-in-device.ts`:

- **Binding.** An HMAC-SHA256 under the control-plane key, with its own label, over the account's tenant id, the issue time and a random 16-byte nonce. The cookie holds the issue time, the nonce and the MAC, not the tenant id. The code route checks the MAC against the account that the code belongs to, and the start route against the account that the typed address owns, so the cookie counts only for that account.
- **Lifetime and rotation.** 400 days from the sign-in that set it, the longest that Chromium keeps a cookie. Every sign-in by code or by invitation sets a new cookie with a new nonce, so a browser that signs in at least once in 400 days stays known. A browser holds one: a sign-in to another account replaces it. Sign-out clears it. A rotated control-plane key makes every cookie unknown.
- **Flags.** `HttpOnly`, `SameSite=Lax`, `Secure` in production, and `Path=/api/evermatter/access`, so only the access routes receive it.
- **Not a credential.** It signs nobody in and opens nothing. A missing, malformed, forged, expired or other account's cookie behaves exactly as no cookie, and the cookie changes no answer either route gives to anyone without a valid one.

A browser with a valid cookie for the account draws its own budget at each step where a stranger could otherwise spend a shared one:

| Step                      | A known browser                                      | Any other browser                                                    |
| ------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------- |
| start request             | its own per-address budget, `startDevice`, 5 an hour | the address's, `startEmail`, 5 an hour                               |
| the new code              | replaces only that browser's earlier codes           | replaces only that browser's earlier codes, by its browser key       |
| a wrong owner's code      | its own failure budget, 20 a day                     | the account's, 20 a day, and the network address's, 50 an hour       |
| a wrong new person's code | (no account yet)                                     | the email address's, 20 a day, and the network address's, 50 an hour |

Both kinds keep `startIp` (20 an hour per network address) and `startBrowser` (1 a minute per browser). A known browser whose own failure budget is spent counts as an unknown one: only someone at that browser can spend it, and the fallback lets the operator's unlock, which cannot know a browser's nonce, reach that browser too.

A new code no longer raises the account's sign-in generation, so it no longer voids other browsers' codes; an email change still does. A code replaces only the earlier codes, and their queued emails, of the same browser: the same browser key, which the start receipt cookie carries across requests, or the same known browser (migration 0111). The challenge cannot name the browser, as each request mints a new one. A new person's code does the same for its queued email (migration 0110). No other bound is needed: every try is compared with one code only, the newest of the trying browser's challenge, the failure budgets bound the tries across every live code, and `startEmail` bounds how many codes unknown browsers can hold.

So a stranger on another network address cannot lock out a browser that holds a valid device cookie for the account, including the system browser that a desktop assistant opens: they cannot spend its start budget, void its code or spend its failure budget. A stranger behind the same network address can still spend that address's `startIp`. Every browser without a valid device cookie for the account stays exposed: one that never signed in, signed out, signed in to another account since, or last signed in more than 400 days ago.

The operator's unlock, `POST /api/exomem/admin/sign-in-unlock` (runbook "Unlock sign-in codes"), clears every budget that can hold one person's sign-in shut: the account's and the email address's failure budgets, the address's start budget, and the network address's failure and start budgets when named. It signs nobody in, and it gives any guesser 20 more tries. A person must ask for it, because automation cannot tell the owner from the stranger: both type codes from the same emails into browsers that the account does not know. The operator acts only on a reply to the operator's own message to the address. Its answer names the budgets that had reached their limit, so an empty answer means the refusal has another cause. The unlock does not restore access: it deletes the budgets' rows, and a stranger who keeps at it can spend them again at once (see what remains).

The code step counts, in the tab's sessionStorage, the emails whose code the server refused. From the second, it adds "Codes from your emails keep failing? Ask support to unlock sign-in", linking to the support page. Every address gets the line under the same condition, so it says nothing about the account.

What remains:

- **Guessing.** Wrong codes are bounded at 20 a day per account plus 20 per browser that signed in to it. Each try takes its units in one conditional statement before its code is compared, and a right code gives them back, so parallel tries across every live code of the account never pass these numbers. A stranger gets the 20 of the account: 7,300 a year, so about 0.7 % a year of guessing a code, against a million values. SP 800-63B §5.2.2 limits consecutive failed attempts on one account to 100; a daily window does not meet that rule as written, and a total cap would let a stranger lock out every unknown browser until an operator acts. Every try needs an email the owner receives.
- **Lockout of browsers without a valid device cookie.** A stranger who spends the account's 20 a day, or the address's start budget of 5 an hour, holds out every browser without a valid device cookie for the account: one that never signed in, such as a new phone or the sign-in window of a newly added assistant, one that signed out or signed in to another account since, and one last signed in more than 400 days ago. The unlock deletes those budgets' rows, but a determined automated stranger, who solves the bot check, drops the receipt cookie and rotates full IPv6 addresses, can spend them again right after it. Against such a stranger, such a browser may never get a working code, and no operator action guarantees one. The person's way in is a browser that holds a valid device cookie, and later a passkey. Half of this residual is new: the address's start budget gated link sign-in too, but a link bypassed the account's failure budget, so holding new browsers out took about 5 bot-check solves an hour and now takes 4 start requests and 20 wrong codes a day. In exchange, browsers that hold a valid device cookie can no longer be held out at all.
- **Sign-out forgets the browser.** Sign-out clears the device cookie, so a browser that signed out is exposed as above until its next sign-in. Keeping the cookie would keep a browser known after the person asked to leave it.
- **Shared network address.** A stranger behind the owner's network address can spend its hourly `startIp` 20 and, for unknown browsers, its failure 50.
- **A stolen device cookie.** Someone who copies a browser's device cookie gets that browser's own budgets: 20 more wrong codes a day and 5 more start requests an hour for that account, still only with codes emailed to the owner. Each of their start requests also replaces the owner's live code in that browser, as a new code from the same known browser does, so they can keep voiding that browser's codes. It is HTTP-only, so a page script cannot read it; it ends at sign-out, at the next sign-in from that browser, or after 400 days.

### 8. The code step tells the truth for every outcome and keeps itself

The step had a lede that hedged ("It says what happens next"), a card with two notes, a free-text field and a Continue button. It now leads with the field:

1. The heading: "Check your email", or "Check your email to connect {app}" for an assistant's sign-in. The paired tiles above it already draw the assistant's glyph.
2. "Sent to {address}" with Change, above the code.
3. Six slots in two groups of three, over one native input. The input carries the accessible name "Sign-in code", `autocomplete="one-time-code"`, `inputmode="numeric"` and takes the focus when the step opens. It keeps digits only, so a pasted "418 290" fills all six. The step sends the code when the sixth digit lands.
4. One line under the slots, which is also the field's description: "If your email has a code, type its six digits. The page goes on by itself." while the field waits; then "Checking…", or the error from decision 6. When the field goes away, its sentence stands in the field's place. Each is announced through the page's live region.
5. The sender, in a line under that: "The email is from {address}.", with the address from `EXOMEM_SENDER`. The subject differs by outcome (a code, or a waitlist place), so the line names only what every email shares. It goes away with the field.
6. A minute after the send, "Nothing after a minute? Look in spam." in the same line as the sender.
7. The inbox shortcut ("Open Gmail ↗", "Open your email app ↗") as the main action when the page knows the inbox, and "Send again" with its countdown.

Every address gets the same step, so the page reveals nothing about accounts, and no line claims a code that a waitlist email does not carry.

The step keeps itself in the tab's sessionStorage: the address, the send time, the countdown's end, the app request's nonce and the refused tries. A reload or a return to the tab opens the step again while the send time is less than 15 minutes old, which is exactly the challenge cookie's lifetime, and only for the same app request. The page reads the stored step after hydration (`useSyncExternalStore`), so the server and the first client render agree. A sign-in and Change clear it.

Two other directions were drawn and rejected:

- **A receipt panel** under the slots, with rows for Sent to, From, For and Works until. It answered the same questions as a table, and read as administration. The time limit is in the email and in the expired state.
- **Progressive help only**: the slots and the address line, with help added as time passes. It was the cleanest, and it still left the step empty until the minute passed.

The shared component is `CodeSlots` in `src/components/exomem/`, added to the design-system showcase. The closest maintained option is the `input-otp` package, which draws slots over one input in the same way. The component here is a few hundred lines with its styles, and an auth page avoids a new dependency for it.

Under reduced motion the caret does not blink, the slots do not pulse while checking, and a refused code does not shake.

## Risks

- **Lockout and guessing** (decision 7). A stranger on another network can hold out only browsers without a valid device cookie for the account. Against a determined automated stranger, such a browser may never get a working code, even after an unlock; the way in is a browser with a valid device cookie. Half of this residual is new: the address's start budget gated link sign-in too, but a link bypassed the account's failure budget, so holding new browsers out took about 5 bot-check solves an hour and now takes 4 start requests and 20 wrong codes a day. In exchange, browsers that hold a valid device cookie can no longer be held out at all. A stranger's guesses stay at 20 a day per account, about 0.7 % a year, however many tries arrive at once.
- **A person who opens the email in another browser** must ask again there. The code never works in a browser that did not ask, so this is the same rule the code had before; only the link's exception is gone.
- **A repeat request inside a window** adds the newest browser to the window's code and extends the code to that browser's deadline, so a code lives at most two windows. The tries stay shared, so a stranger who repeats the request adds no tries; before this change, the repeat moved the code away from the person's browser.
- **Archive order.** Changes `launch-exomem-cloud-web`, `end-silent-sign-in` and `ready-every-assistant` add or modify requirements that this change removes or modifies, and two of them modify the same requirement. This change archives after all three, so its text is the last one applied; archived before them, it would be overwritten.

## Open questions

1. Should accepting an operator or friend invitation also go through a code, so that the invitation link becomes a view only? Deferred (decision 2).
2. Should a later migration drop the unused 0108 columns once this change has shipped? Deferred (decision 3).

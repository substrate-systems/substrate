## Context

Seven places insert an owner session: the emailed code, the second step, a passkey, the end of a recovery, the end of a reset, and two invitation admissions. Each holds the account's row lock, or creates the account, in the transaction that inserts the session.

The cookie `evermatter_sign_in_device` gives a returning browser its own budget of wrong codes. It cannot mark a known browser: sign-out clears it, each sign-in mints a new value, and the database holds no record of it.

Terms: a *known browser* is one whose token the account has on record. A *new browser* is any other. A *factor* is a passkey or the authenticator app.

## Goals / Non-goals

Goals: the owner learns of a stranger's first sign-in within minutes and can end it from Home. A person who signs in as usual gets nothing.

Non-goals: to recognise a browser without its cookie, to name a place, to judge whether a sign-in is suspicious, or to stop one.

## Decisions

### 1. The token and its cookie

The cookie `evermatter_known_browser` holds 32 random bytes. It is HttpOnly, Secure in production, SameSite=Lax, and has the path `/`. It lasts 400 days, and each sign-in renews it. No sign-out clears it. It has no `__Host-` prefix, because none of the site's cookies has one.

The stored digest is SHA-256 over a fixed label, the account ID and the token. So the rows of two accounts that share a browser cannot be linked.

A malformed cookie counts as absent. A caller who sends a token of their own choice gains nothing: it is unknown until their own sign-in succeeds, and that sign-in sends the email.

### 2. What the database keeps

`exomem_known_browsers` holds, per account and browser: the digest, the times of the first and the latest sign-in, and whether its email was sent, held back or not needed.

`exomem_tenants.browsers_known_since` is set once, when the account's first browser becomes known. It decides whether a browser is the first. A count of rows cannot decide that: rows are deleted later, and the account would then get a second silent first browser.

### 3. One function, in the session's transaction

One function runs after each of the seven inserts. Usually it is one update that finds the row and renews its time. Otherwise it adds the row, decides about the email and queues it. The account's row lock serialises two sign-ins, so only one can be the first browser and the limits count correctly.

The email's row stands in the same transaction as the session, so a crash between the two cannot lose the warning. The function runs inside a savepoint. An error there rolls back to the savepoint and logs an event without content, and the sign-in goes on. The browser then stays unknown until its next sign-in.

The answer never waits for the mail provider: `dispatchQueuedEmailsSoon` sends after the response, and the delivery job sends whatever that missed.

### 4. Who gets no email

- The account's first browser. For a new account this is the one that signs up.
- A browser that is signed in at the release. Home reads the account route at each page load. Without the cookie, the route makes the browser known if `browsers_known_since` is empty or later than the start of the session. The start of the session is then the time of its first and latest sign-in. No session that starts after the first known browser passes that check. Sessions last seven days, so this path is removed after that.
- Reviewer accounts and reviewer sessions. Operator requests make no owner session.
- Connecting an app from a known browser, which makes no session. An app that opens the sign-in in a window with its own cookies does send the email.

### 5. The email

The recipient is the account's address at the time of the sign-in. A stranger who then changes the address cannot redirect the warning. The row expires after seven days.

The time is shown in the time zone that the account had before this sign-in, with its offset. A sign-in can overwrite that zone with the browser's, which would be the stranger's.

`bowser` names the browser and the system from the first 512 characters of the User-Agent. Only names from the library's own lists are used. Its fallback copies text from the User-Agent, so a stranger could otherwise write into our email. The names are approximate: a tablet can call itself a Mac, and some browsers call themselves Chrome.

> **New sign-in to your Evermatter**
>
> Chrome on Windows signed in to your Evermatter on 14 October, 09:20 (GMT+3). This browser is new to your account.
>
> If this was you, you don’t need to do anything.
>
> If it wasn’t you:
>
> 1. Change the password of this mailbox, because our sign-in codes come here.
> 2. Open Home and sign in. In Settings, choose “Sign out everywhere”.
> 3. Sign in again. Under Apps, disconnect every app you don’t know.
>
> Or reply to this email.
>
> [Open Home]
>
> We send this when a browser signs in to your account for the first time.

An unknown browser is "A browser we could not name". The link opens Home's plain address and signs nobody in.

**Why this order.** Each step closes the way back that would undo the next one:

- The mailbox comes first. A stranger who still reads it can sign in again right after step 2.
- Signing out comes before the apps. Approving an app needs only a live session, so a stranger who is still signed in could connect one again.
- Step 2 ends this browser's session too, so the person signs in a second time.

The order is the same for an account with a factor; its owner also passes the second step at each sign-in. The steps do not remove a passkey that the stranger added. The existing notice of that passkey tells the owner to check the passkeys.

### 6. Sign out everywhere

It is the last row of "Account" in Settings. "Sign out" itself stands at the foot of every page of Home. The row asks once more before it acts, in the same way as "Disconnect":

| State | Title | Line | Buttons |
| --- | --- | --- | --- |
| At rest | Sign out everywhere | Every browser, this one too | Sign out |
| Asking | Sign out everywhere? | You’ll need to sign in again. Your apps stay connected: check them under Apps. | Cancel, Sign out |
| Failed | Sign out everywhere? | That didn’t finish. Try again in a minute. | Cancel, Sign out |

"Apps" in that line is a link. Afterwards Home goes to the sign-in page.

`revokeTenantSessions` is not enough. It ends the stored sessions, without the account's row lock. It leaves out:

- a sign-in or an app approval that runs at the same moment and commits just after it;
- an app approval that the app has not used, valid for 5 minutes;
- an emailed code that nobody has used, valid for 15 minutes;
- a second step in progress, valid for 10 minutes;
- a pending change of the email address, valid for 15 minutes. Its link needs no session, and it would move the account to the stranger's address.

The new function ends all of these in one transaction, under the row lock. For the sessions and the approvals it reuses what the first factor runs, `keepOnlySession`, and keeps none. It raises `magic_link_generation`, which voids every unused code. It deletes the pending second steps and the pending change of address, as a recovery does.

The route needs a live owner session, the same origin and the CSRF value. It needs no code and no factor, because it only takes access away. It is not for reviewers. The answer clears the session cookies and the sign-in device cookie, as sign-out does, and keeps the known-browser cookie.

Connected apps stay, because each takes work to connect again. Apps lists them with "Disconnect".

### 7. Forgetting

"Sign out everywhere", a recovery and a finished reset forget every known browser of the account except the one that asks. They also set `browsers_known_since` if it is empty, so nobody can become a silent first browser afterwards.

- The stranger's browser was announced once and is known. If it stayed known, its return would be silent, just after the owner acted on the warning.
- The asking browser keeps its cookie and its row, so the owner's next sign-in there sends no email.
- The price: each other browser of the owner sends one email at its next sign-in. Those emails count towards the limits.

A first factor forgets nothing: everyone who adds a passkey would get an email for each other device.

A row is also deleted after 400 days without a sign-in, by the reconcile job in bounded steps, and at account deletion. An account keeps at most 50 rows; a further one replaces the browser that signed in longest ago.

### 8. The limits

An account gets at most three of these emails in any 24 hours and ten in any 30 days. Below the limits each email goes out at once. A sign-in over a limit makes its browser known and is marked as held back.

The limits count the emails in the outbox, whose rows stay when a browser is forgotten. So nobody can reset them with "Sign out everywhere".

The email that reaches a limit adds: "This is the third of these emails in 24 hours. The next one can come after 15 October, 09:20 (GMT+3)." The one for 30 days adds that clearing cookies makes a browser new each time. The first email after a pause says how many other new browsers signed in since the last email, without those forgotten in between.

Three in a day covers a computer, a phone and a tablet. Ten in 30 days is for a person who clears cookies at every visit. Both numbers are a judgement.

Rejected: one email per kind of browser. A stranger with the owner's kind would stay hidden.

### 9. The privacy page

These words go live together with the email. In "Account and authorization data", the first sentence becomes:

> Email address, invitation and consent state, client registration metadata, session and OAuth token digests, a record of each browser that signed in to your account, and account status. The record of a browser holds a digest, the times of its first and last sign-in, and whether we sent you an email about it. We use it only to tell you when a new browser signs in. The digest comes from a random cookie that stays in your browser after you sign out, for up to 400 days after your last sign-in there. The record does not hold the browser’s name. The email does, so our queue holds the name until we send the email or stop trying. After that we keep the email like every other email we send you.

"Retention, export, and deletion" gets:

> We delete the record of a browser when it has not signed in for 400 days, and every record when your account is deleted.

## What stays uncovered

- An existing account where the stranger signs in after the release before the owner signs in or opens Home: the stranger's browser becomes known silently. So does a stranger's browser that is signed in at the release.
- A browser that was announced once sends nothing at its later sign-ins, until it is forgotten.
- A stranger who chooses "Sign out everywhere" keeps their own browser known. The owner notices the sign-out.
- A copied session cookie, which involves no sign-in, and a stranger who uses the owner's own browser.
- A stranger who deletes the email from the mailbox.
- A stranger who has already changed the account's address, or added its first factor where that is offered. The owner cannot sign in then, and only a reply to the email helps.
- A stranger who signs in during a pause. The next email counts that browser.
- An account before its first payment has no Settings page, so step 2 does not exist there. It has no memory to read yet.
- An access-log code outlives every session by design. It opens the log, not the memory.

## Load

The target is 10,000 accounts. With two browsers each and a seven-day session, that is about 20,000 sign-ins a week, or two a minute. The table holds at most 500,000 small rows, and each statement of a sign-in reads at most 50 of them through the account's index.

A known browser adds three short statements to a sign-in, a new one about nine. The budget is 50 ms at the 95th percentile. The account route gains nothing when the cookie is present. "Sign out everywhere" runs about seven short statements on one account.

## Migration and undo

The migration runs before the new code. It adds one table and one empty column, and replaces the outbox's kind check with `NOT VALID`, under a five-second lock limit. The code before it ignores all three. A sign-in that the old version still serves during the release sends no email.

To undo it, deploy the previous version. Sign-ins work as before, and the rows and cookies stay unused. An email that is still queued then fails as an unknown kind. The privacy page goes back with it.

## Risks

- **False alarms.** A private window, cleared cookies and a new device are new browsers. So is a second device that was signed out at the release. The email therefore starts with "If this was you, you don’t need to do anything".
- **Lookalike emails.** A forged copy could link to a false Home. The text names the path in Home, so a person can go there without the link.
- **The daily sign-in proof** stops at any site email without a code, so it must skip this one. Its test account reaches the limit of ten, so the proof cannot expect the email every day.

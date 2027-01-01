## Context

Seven places insert an owner session: the emailed code, the second step, a passkey, the end of a recovery, the end of a reset, and two invitation admissions. Each one holds the account's row lock, or creates the account, in the transaction that inserts the session. Each of their routes already sets the session cookies.

The site has a sign-in device cookie, `evermatter_sign_in_device`. It gives a returning browser its own budget of wrong codes. It cannot mark a known browser: sign-out clears it, each sign-in mints a new value, it names one account, and the database holds no record of it. Keeping it after sign-out would change who gets a budget. A second cookie leaves that protection alone.

Terms: a *known browser* is a browser whose token the account has on record. A *new browser* is any other. A *factor* is a passkey or the authenticator app.

## Goals / Non-goals

Goals: the owner learns of a stranger's first sign-in within minutes, from an email that tells them what to do. A person who signs in as usual gets nothing.

Non-goals: to recognise a browser without its cookie, to name a place, to judge whether a sign-in is suspicious, or to stop a sign-in.

## Decisions

### 1. The token and its cookie

The cookie `evermatter_known_browser` holds 32 random bytes. It is HttpOnly, Secure in production, SameSite=Lax, and has the path `/`. It lasts 400 days, the longest that Chrome allows, and each sign-in renews it. Sign-out does not clear it. It has no `__Host-` prefix, because none of the site's cookies has one.

One browser has one token for every account. The stored digest is SHA-256 over a fixed label, the account ID and the token, so the rows of two accounts that share a browser cannot be linked. The token has 256 random bits, so the digest needs no key.

A malformed cookie counts as absent. A caller who sends a token of their own choice gains nothing: it is unknown until their own sign-in succeeds, and that sign-in sends the email.

### 2. What the database keeps

`exomem_known_browsers` holds, per account and browser: the digest, the time of the first and the latest sign-in, and whether its email was sent, held back or not needed. It holds no browser name, User-Agent or network address.

`exomem_tenants.browsers_known_since` is set once, when the account's first browser becomes known. It decides whether a browser is the account's first. A count of rows cannot decide that, because rows are deleted later and an old account would then get a second silent first browser.

### 3. One function, in the session's transaction

One function in `known-browsers.ts` runs after each of the seven inserts. In the usual case it is one update that finds the row and renews its time. Otherwise it adds the row, decides about the email and queues it. The account's row lock serialises two sign-ins, so only one can be the first browser and the limits count correctly.

**The email's row stands in the same transaction as the session.** The session and the row are then stored together, and a crash after the commit loses nothing. The function runs inside a savepoint. An error there rolls back to the savepoint, logs an event without content, and the sign-in goes on. Rejected: a second transaction after the sign-in, because a failure between the two would lose the warning without a trace.

The route sets the cookie at every sign-in, also after an error. The browser then stays unknown until its next sign-in, which sends the email unless the account still has no known browser.

The answer never waits for the mail provider. `dispatchQueuedEmailsSoon` sends after the response, and the delivery job sends whatever that missed.

### 4. Who gets no email

- The account's first browser. For a new account this is the browser that signs up.
- A browser that is signed in at the release. Home reads the account route at each page load. When the cookie is absent and the session is older than `browsers_known_since`, or that column is empty, the route makes the browser known and sets the cookie. Once the column is set, every later session starts at or after that time, so a copied cookie of such a session adds nothing. With the cookie present the route does no extra work; without it, one read by key. Sessions last seven days, so this path is removed after that.
- Reviewer accounts and reviewer sessions. Operator requests carry a token and make no owner session.
- Connecting an app from a known browser, which makes no session. When an app opens the sign-in in a window with its own cookies, that window is a new browser and sends the email.

### 5. The email

The recipient is the account's address at the time of the sign-in, as for `sign_in_factor_notice`. A stranger who then changes the address cannot redirect the warning. The row expires after seven days.

The time is shown in the time zone that the account had before this sign-in, with its offset written out. The emailed-code sign-in and the invitation can overwrite the account's time zone with the browser's. Read afterwards, it would be the stranger's.

`bowser` names the browser and the system from the User-Agent, of which at most 512 characters are read. Only names from the library's own lists are used. Its fallback copies text from the User-Agent, so a stranger could otherwise write a sentence or an address into our email. The names are approximate: a tablet can call itself a Mac, and some browsers call themselves Chrome.

The remedy depends on the account, read when the email is sent.

> **New sign-in to your Evermatter**
>
> Chrome on Windows signed in to your Evermatter on 14 October, 09:20 (GMT+3). This browser is new to your account.
>
> If this was you, you don’t need to do anything.
>
> *Without a factor:*
> If it wasn’t you, change the password of this mailbox first, because our sign-in codes come here. Then open Home and go to Settings, then Sign-in. Add a passkey or an authenticator app: that signs out every other browser. Under Apps, disconnect every app you don’t know.
>
> *With a factor and a recovery code:*
> If it wasn’t you, change the password of this mailbox first, because our sign-in codes come here. Then sign out and sign in again with your email. At the second step, choose “Lost your passkey or authenticator app?” and recover with your recovery code. That signs out every browser and removes every passkey, the authenticator app and every app connection. Then add a new passkey.
>
> *With a factor and no recovery code:*
> If it wasn’t you, change the password of this mailbox first, because our sign-in codes come here. Then open Home and go to Settings, then Sign-in. Remove every passkey and the authenticator app, then add a new passkey: that signs out every other browser. Under Apps, disconnect every app you don’t know.
>
> [Open Home]
>
> We send this when a browser signs in to your account for the first time. If you need help, reply to this email.

For an unknown browser the first sentence starts "A browser we could not name signed in". The link opens Home's plain address. It carries no token and signs nobody in.

### 6. What the product offers a person today

- *Without a factor*, the steps above are complete. Adding the first factor ends every other session and every app approval that is not yet used. Apps that are already connected stay until the person disconnects them.
- *With a factor and a recovery code*, a recovery ends everything at once. It is a hard step: the person connects every app again.
- *With a factor and no recovery code*, the person removes every factor and adds one again. The new one counts as a first factor and ends every other session. Removing a factor alone ends no session. Between the two steps the account has no factor, and the stranger's session is still live. Adding a factor then needs a code from the mailbox, which is why the email puts the mailbox first. Under the tenant lock the last unlock method cannot be removed, so this way can be closed there.

No action signs out the other browsers by itself. Without the steps above, a session ends seven days after it started. A "Sign out other browsers" action in Home would replace the hard steps. It is a change of its own, and the email gets shorter when it exists.

### 7. The limits

An account gets at most three of these emails in any 24 hours and ten in any 30 days. Within the limits each email goes out at once, so the first strange sign-in is told at once unless the account used up a limit before it. A sign-in over a limit makes its browser known and is marked as held back.

The email that reaches a limit adds: "This is the third of these emails in 24 hours. The next one can come after 15 October, 09:20 (GMT+3)." The one for 30 days adds that clearing cookies makes a browser new each time. The first email after a pause adds how many other new browsers signed in since the last email.

Three in a day covers a person who sets up a computer, a phone and a tablet. Ten in 30 days is for a person who clears cookies at every visit: without it they get an email at each visit. Their price is a pause of up to four weeks, which the tenth email announces.

Rejected: one email per kind of browser. A stranger with the same kind as the owner would stay hidden, and the kind would have to be stored.

### 8. Forgetting

- A recovery and a finished reset delete the account's rows, except the one of the browser that does it. They also set `browsers_known_since` when it is empty, so the browser that finishes cannot count as a silent first one. A stranger's browser that was announced once is then new again.
- A first factor deletes nothing. It ends the other sessions, and the other browsers now need the factor. Deleting the rows would email everyone who adds a passkey once for each of their other devices.
- A browser that has not signed in for 400 days is deleted by the reconcile job, in bounded steps.
- An account keeps at most 50 browsers. A further one removes the browser that signed in longest ago, except a row that still counts towards a limit.
- Account deletion deletes the rows and empties the column.

## What stays uncovered

- An existing account where the stranger signs in after the release before the owner signs in or opens Home: the stranger's browser becomes known silently. So does the browser of a stranger who is signed in at the release.
- A browser that was announced once stays known until a recovery or a reset. Its later sign-ins send nothing.
- A copied session cookie, which involves no sign-in, and a stranger who uses the owner's own browser.
- A stranger who reads the mailbox and deletes the email before the owner sees it. There is no second channel in this change.
- A stranger who adds the account's first passkey or authenticator app right after the sign-in. That ends the owner's sessions, and the owner cannot pass the second step. The existing factor notice says that we cannot undo this yet. Help then comes only by a reply to the email.
- A stranger who signs in during a pause. The next email counts that browser.

## Load

The target is 10,000 accounts. With two browsers each and a seven-day session, that is about 20,000 sign-ins a week, or two a minute. The table holds at most 500,000 small rows. Every statement of a sign-in finds its rows through the account's index and reads at most 50.

A sign-in from a known browser runs three short statements more, and one from a new browser about eight. The budget is 50 ms at the 95th percentile. The account route gains nothing when the cookie is present.

## Migration and undo

The migration runs before the new code. It adds one table and one empty column, and replaces the outbox's kind check with `NOT VALID`, under a five-second lock limit. The code before it ignores all three. A sign-in that the old version still serves during the release sends no email.

To undo it, deploy the previous version. Sign-ins work as before, and the rows and cookies stay unused. An email that is still queued then fails as an unknown kind, because the old code cannot render it.

## Risks

- **False alarms.** A private window, cleared cookies and a new device are new browsers. So is a second device that was signed out at the release: it sends one email at its next sign-in. The email therefore starts with "If this was you, you don’t need to do anything".
- **Lookalike emails.** A forged copy could link to a false Home. The factor notices have the same risk today. The text names the path in Home, so a person can go there without the link.
- **The factor switch.** The step "Add a passkey" exists only while `EXOMEM_SIGN_IN_FACTORS` is on. Check it before the release.
- **The daily sign-in proof** stops at any site email without a code. It must skip this one. Its test account reaches the limit of ten, so the proof cannot expect the email every day.

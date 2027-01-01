## Context

Seven places insert an owner session: the emailed code, the second step, a passkey, the end of a recovery, the end of a reset, and two invitation admissions. Each holds the account's row lock, or creates the account, in the transaction that inserts the session.

The cookie `evermatter_sign_in_device` gives a returning browser its own budget of wrong codes. Sign-out clears it, each sign-in mints a new value, and the database holds no record of it. It holds the time of its issue, and its signature covers that time and the account.

Terms: a *recorded browser* is one whose token the account has on record. A *new browser* is any other. A *factor* is a passkey or the authenticator app.

## Goals / Non-goals

Goals: the owner learns of a stranger's first sign-in and can end it from Home. A person who signs in as usual gets nothing.

Non-goals: to recognise a browser without its cookie, to name a place, to judge whether a sign-in is suspicious, or to stop one.

## Decisions

### 1. The token and its cookie

The cookie `evermatter_recorded_browser` holds 32 random bytes. It is HttpOnly, Secure in production, SameSite=Lax, and has the path `/api`: every route that reads it lies there, so no page request carries it. It lasts 400 days, and each sign-in renews it. No sign-out clears it. It has no `__Host-` prefix, because none of the site's cookies has one.

The stored digest is SHA-256 over a fixed label, the account ID and the token. So the rows of two accounts that share a browser cannot be linked.

A malformed cookie counts as absent. A caller who chooses their own token gains nothing in their own browser: that sign-in sends the email. A token that somebody copies from the owner's browser, or plants in it, is different. The account records it at the owner's sign-in, so the other browser that holds it signs in without an email. "Sign out everywhere" ends that, because it gives the asking browser a new token (section 7). It does not end a cookie that somebody with the owner's browser in hand planted at a narrower path, which the browser sends first.

`exomem_recorded_browsers` holds, per account and browser, the digest and the time of the latest sign-in.

### 2. One function, in the session's transaction

One function runs after each of the seven inserts. Usually it is one update that finds the row and renews its time. Otherwise it adds the row and queues the email. The account's row lock serialises two sign-ins, so the limit counts correctly.

The email's row stands in the same transaction as the session, so a crash between the two cannot lose the warning. The function runs inside a savepoint. An error there rolls back to the savepoint, and the sign-in goes on. The logged event holds the SQLSTATE, or the name of any other error, and nothing else of it. The browser then stays unrecorded until its next sign-in, which sends the email.

The delivery job sends the email within about a minute, like the notices about factors. The sign-in itself never talks to the mail provider.

### 3. Who gets no email

- The sign-in that opens the account, or a deleted one again: nobody else can have a browser there yet. An account that was never paid for exists already. An invitation admits it again, and a stranger who reads the mailbox can use that invitation. So a new browser there sends the email.
- A browser that signed in to this account before the release, which its sign-in device cookie proves. `exomem_tenants.device_cookie_counts_until` holds the time of the migration for the accounts that exist then, and nothing for later ones. A valid device cookie for the account with an earlier issue time makes the browser recorded in silence. One from before the account's last recovery or reset does not, because that ended every session and may have put a stranger out. Forgetting the browsers empties the column, so the cookie proves nothing afterwards.
- Reviewer accounts and reviewer sessions. Operator requests make no owner session.
- Connecting an app, which makes no session. An app can open the sign-in in a window of its own, with its own cookies. That counts like any other sign-in.

Everybody else gets the email, the owner of an existing account too: a browser that was signed out at the release holds no device cookie. A silent first browser for every existing account would be simpler, but a stranger could take that place.

The device cookie counts only for this transition. It lasts 400 days, so the rule and its column can go 400 days after the release.

### 4. The email

The recipient is the account's address at the time of the sign-in. A stranger who then changes the address cannot redirect the warning. The row expires seven days after it is due.

The time is shown in the time zone that the account had before this sign-in, with its offset. A sign-in with an emailed code or an invitation overwrites that zone with the browser's, which would be the stranger's.

`bowser` names the browser and the system from the first 512 characters of the User-Agent. Only names from the library's own lists are used. Its fallback copies text from the User-Agent, so a stranger could otherwise write into our email. The names are approximate: a tablet can call itself a Mac, and some browsers call themselves Chrome.

> **New sign-in to your Evermatter**
>
> Chrome on Windows signed in to your Evermatter on 14 October, 09:20 (GMT+3). We don’t recognise this browser.
>
> If this was you, you don’t need to do anything.
>
> If it wasn’t you:
>
> 1. Change the password of this mailbox, because our sign-in codes come here.
> 2. Open Home and sign in. In Settings, choose “Sign out everywhere”.
> 3. Sign in again. Under Apps, disconnect every app, then connect yours again. A stranger’s app can look the same as yours.
>
> Or reply to this email.
>
> [Open Home]
>
> We send this when we don’t recognise a browser. That also happens after you clear cookies or use Sign out everywhere.

An unknown browser is "A browser we could not name". The link opens Home's plain address and signs nobody in. For an account with a factor, step 2 reads:

> 2. Open Home and sign in. In Settings, remove every passkey and authenticator app that you don’t know, replace your recovery code, then choose “Sign out everywhere”.

**Why this order.** Each step closes the way back that would undo the next one:

- The mailbox comes first. A stranger who still reads it can sign in again right after step 2.
- Unknown passkeys go before signing out. Removing one ends no session, so a stranger who signs in with it in between would stay signed in. The recovery code goes with them: a stranger who made or copied one could take the account back with it.
- Signing out comes before the apps. Approving an app needs only a live session, so a stranger who is still signed in could connect one again.
- Step 2 ends this browser's session too, so the person signs in a second time.

**Why every app.** An account has one live grant per client. A stranger who connects their own Claude gets their tokens under the owner's "Claude" entry, and the list cannot show it. "Disconnect" revokes the grant, every token family and access token under it, and each code not yet exchanged. So it ends the stranger's access too.

### 5. The limit

An account gets at most three of these emails in any 24 hours at one address. Below that each email goes out at once.

The next new browser after the third queues one further email, due when the oldest of the three is 24 hours old. It names the sign-in that queued it:

> Firefox on Android signed in to your Evermatter on 15 October, 02:10 (GMT+3). We don’t recognise this browser. More browsers may have signed in since then.

The next lines are "If all of these were you, you don’t need to do anything." and "If not:", because one familiar sign-in says nothing about the others. The same steps follow. Every other new browser before that time adds nothing, because this email covers it. One dedupe key per pause makes a second one impossible. Once due, this email counts towards the limit like the others.

The limit counts the emails in the outbox, by the time each was due, that are due, under way or sent. An email that failed, expired or was cancelled does not use it up. Forgetting the browsers does not reset it, because the outbox keeps its rows. For the same reason a further email that waits goes out after "Sign out everywhere" too.

The limit belongs to an account and an address together. After a change of the address, the new one gets its own email at once, and the former one still gets the email that waits for it.

Three covers a computer, a phone and a tablet on one day. The number is a judgement.

Rejected: one email per kind of browser. A stranger with the owner's kind would stay hidden.

### 6. Sign out everywhere

It is the last row of "Account" in Settings. "Sign out" itself stands at the foot of every page of Home. The row asks once more before it acts, in the same way as "Disconnect":

| State | Title | Line | Buttons |
| --- | --- | --- | --- |
| At rest | Your browsers | Signs out this browser too | Sign out everywhere |
| Asking | Sign out everywhere? | You’ll need to sign in again with a code sent to (the account's address). Your apps stay connected. If somebody else got in, disconnect every app under Apps, then connect yours again. A stranger’s app can look the same as yours. | Cancel, Sign out everywhere |
| Working | Sign out everywhere? | The same line | Cancel (off), Signing out… |
| Failed | Sign out everywhere? | That didn’t finish. Try again in a minute. | Cancel, Sign out everywhere |

"Apps" in that line is a link. The line names the address because a stranger may have changed it. An owner who sees another address there can stop before they end their own last session.

Afterwards Home goes to the sign-in page. It goes there too when this browser's session has ended already, because only a new sign-in helps then. The second press of a double click does not count as the answer to the question, here and at "Disconnect".

Ending the stored sessions is not enough. Without more, these would stay:

- a sign-in or an app approval that runs at the same moment and commits just after it;
- an app approval that the app has not used, valid for 5 minutes;
- an emailed code that nobody has used, valid for 15 minutes;
- a second step in progress, valid for 10 minutes;
- a pending change of the email address, valid for 15 minutes. Its link needs no session, and it would move the account to the stranger's address.

The function ends all of these in one transaction, under the account's row lock. For the sessions and the approvals it reuses what the first factor runs, and keeps none. It raises `magic_link_generation`, which voids every unused code. It deletes the pending second steps and the pending change of address, as a recovery does.

The route needs a live owner session, the same origin and the CSRF value. It needs no code and no factor, because it only takes access away. It is not for reviewers.

The answer clears the session cookies, keeps the sign-in device cookie and sets the recorded-browser cookie to the new token. So the owner returns as a recorded browser with their own budget of wrong codes.

Connected apps stay, because each takes work to connect again and most people who press this have no stranger in the account.

### 7. Forgetting

"Sign out everywhere", a recovery and a finished reset delete every recorded browser of the account except the one that asks. They also empty `device_cookie_counts_until`, as does the end of an account deletion. A finished reset forgets before its own sign-in is checked, so a browser that only its device cookie vouched for sends the email there.

- The stranger's browser was announced once and is recorded. If it stayed so, its return would be silent, just after the owner acted on the warning.
- The asking browser keeps its row, so the owner's next sign-in there sends no email. If it has none, it gets none: otherwise a copied session cookie could record a stranger's browser.
- "Sign out everywhere" puts a new token in that row and in the cookie. A browser that holds a copy of the former token is new again. A recovery and a reset keep the token, so a copy of it outlives them.
- The price: each other browser of the owner sends one email at its next sign-in. Another account that uses the asking browser gets one too, because its row holds the former token.

A first factor forgets nothing: everyone who adds a passkey would get an email for each other device.

A row is also deleted after 400 days without a sign-in, by the reconcile job in bounded steps, and at account deletion. An account keeps at most 50 rows; a further one replaces the browser that signed in longest ago.

### 8. The privacy page

One entry in "Data we process" goes live together with the email:

> **Browsers that sign in:** when somebody signs in to your account from a browser that we don’t recognise, we email you: the time, the kind of browser, and what to do if it wasn’t you. To notice a new browser, we keep a random code in a cookie on it, which stays after you sign out. With your account we keep a scrambled copy of that code and the time of the last sign-in there. We keep both for up to 400 days after that sign-in. Our copy goes earlier if you delete your account. Our legal basis is our legitimate interest in keeping your account safe (GDPR Article 6(1)(f)).

## What stays uncovered

After the email:

- A stranger who deletes the email from the mailbox.
- A stranger who has already changed the account's address, or added its first factor where that is offered. The owner cannot sign in then, and only a reply to the email helps.
- A browser that was announced once sends nothing at its later sign-ins, until it is forgotten.
- A stranger's browser that signed in before the release and still holds its device cookie.
- A copied session cookie, which involves no sign-in, and a stranger who uses the owner's own browser.
- A recorded-browser token that somebody copied from the owner's browser or planted there, until "Sign out everywhere".
- An email that the provider refuses for good.

After "Sign out everywhere":

- A stranger who presses it first keeps their own browser recorded. The owner notices the sign-out.
- A download ticket works until it expires, 15 minutes by default, and an export link for 5 minutes. An access-log code outlives every session by design. It opens the log, not the memory.
- A sign-in reset that waits for its end goes on. It has its own emails and its own way to stop it.
- The stranger's browser keeps its device cookie, so it keeps a budget of wrong codes of its own.
- An account before its first payment has no Settings page, so step 2 does not exist there. It has no memory to read yet.

## Load

The target is 10,000 accounts. With two browsers each and a seven-day session, that is about 20,000 sign-ins a week, or two a minute. The table holds at most 500,000 small rows, and each statement of a sign-in reads at most 50 of them through the account's index.

A recorded browser adds three short statements to a sign-in, a new one about eight. The budget is 50 ms at the 95th percentile. "Sign out everywhere" runs about ten short statements on one account.

## Migration and undo

The migration runs before the new code. It adds one column and one table, and replaces the outbox's kind check with `NOT VALID`, under a five-second lock limit. The column comes first, because it takes the strongest lock on `exomem_tenants`. The other order could deadlock with a sign-in. The code before it ignores all three. A browser that the old version still signs in between the migration and the release sends one email at its next sign-in.

To undo it, deploy the previous version. Sign-ins work as before, and the rows and cookies stay unused. The earlier version neither prunes the rows nor deletes them with an account, so the runbook says when to empty the table. An email that is still queued then fails as an unknown kind. The privacy page goes back with it.

## Risks

- **False alarms.** A private window, cleared cookies, a new device and a browser that was signed out at the release are new browsers. The email therefore starts with "If this was you, you don’t need to do anything", and its small print names the usual causes.
- **Lookalike emails.** A forged copy could link to a false Home. The text names the path in Home, so a person can go there without the link.
- **The daily sign-in proof** stops at any site email without a code, so it skips this one while it waits for a code. Afterwards it waits up to five minutes for it, so the proof fails when the email stops coming. Until the release with this change is live, that last case fails.

## Decisions

### At the bound, the network with the most places gives one up

`createAuthorizationTransaction` counts the live pending rows. Below the bound it only inserts. At the bound the same statement deletes one row and then inserts. It ranks the rows by the number of places that their network holds, then by the oldest place of that network, then by age, and it takes the first row that no other request has locked. The order covers every row, so starts at the same moment each find a row of their own. If every row is locked, the start is refused.

- **Network.** An IPv6 address counts by its /48, and any other address by itself. These are the keys that the authorize route already uses for its limits.
- **The bound is approximate.** Starts run side by side, so a few of them can pass the bound together. The number then stays there until rows end.
- **Client.** A client that is not admitted takes no place.
- **Events.** A start that ends another request emits `oauth.authorize.admitted` with `displacedPending`, so operators see when the bound is reached. A start that finds no place emits `oauth.authorize.refused` with the reason `no_place`.

**What a displaced person loses.** Their request ends before its ten minutes are over. Reading the consent page or waiting for an emailed code does not protect the row; only the final step locks it. Their page then says that the request has ended, and they start again from the app. A new person who was entering their emailed code gets their account, and connects the app in a second try. Inside the busiest network the oldest request goes first, so an office behind one address can lose requests of its own people when it holds the most places.

The gain is worth this. At the bound somebody waits in any case, and this rule picks the network that uses the most.

**Alternative: refuse the new start.** Then the networks that came first keep every place, and a person on any other network waits for them.

**Alternative: a larger bound.** It moves the point at which the bound is reached and does not change who waits.

**Alternative: a bound of live rows per network.** A bound that is low enough to protect the others would also refuse an office behind one address while places are free.

**Alternative: no row before consent.** The browser could carry the sealed request in a cookie. `state` and `client_id` may each be 2,048 characters long, and sealing adds to that, so the request can pass the size that browsers allow for one cookie.

### The row holds a keyed digest of the network

The digest uses the control plane's key and the same function as the rate-limit store, with a scope of its own. The row holds no address. The digest is cleared when the request is used, because only an unused request holds a place. The row is deleted after it expires, or one day after it is used, as before.

### A new access-log code ends the earlier ones for the same log

The insert and the end of the earlier codes are one transaction. The tenant row is locked first, so two codes made at once follow each other and the later one stays. A log session is valid only while its code is, so those sessions end too. A browser can keep the cookie of an ended log session, and that cookie gives no access. When the owner is signed in there, they read their log through their own session.

- **Scope.** A code opens the log of one server, and a new code ends only codes for that server. An account that gets a new server can still hold a code for the log of the earlier one. That code may be the only way to that log, so it stays. The page says "for this log".
- **When the earlier code ends.** It ends when the new one is made, not when the owner saves the new one. An owner who loses the answer makes another code, which they can do while they are signed in. The page shows the new code at once and says that it replaces the earlier one.
- **After deletion.** There is no signed-in session, so nobody can make or replace a code. The last code stays valid until the retention period ends.

**Alternative: a separate "end this code" action.** An owner who makes a new code and does not save it has the same result, so the page needs no second action.

## Migration

The column is nullable without a default, so adding it rewrites no row, and the previous version of the service inserts without it. A row without a digest is not displaced.

The migration gives up after waiting five seconds for a lock, and the deploy can then be run again.

To undo the release, deploy the previous version and leave the column in place.

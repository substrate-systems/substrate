## Decisions

### The existing rate-limit store bounds a network's pending rows

The authorize route takes a second fixed-window limit for an IPv6 caller, keyed by its /48: 500 requests in 10 minutes. The window is as long as a pending row lives. A /48 therefore holds at most 500 unexpired rows from one window, and at most 1,000 across the turn of two windows, half of the 2,000 rows that all networks share. An IPv4 address keeps its limit of 60.

500 in 10 minutes is 72,000 a day. A company or a mobile carrier's subscribers behind one /48 stay far below that, because a person connects an app once and not repeatedly.

**Alternative: count the live rows per network.** This would be exact, but the pending row does not record a network, so it needs a new column, an index and a migration. The rate-limit store needs none. The cost is that the limit counts requests and not live rows: an approved request, or one refused after the check, counts until its window ends.

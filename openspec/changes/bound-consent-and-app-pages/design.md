## Decisions

### The existing rate-limit store bounds a network's pending rows

The authorize route takes a second fixed-window limit for an IPv6 caller, keyed by its /48: 500 requests in 10 minutes. The window is as long as a pending row lives. A /48 therefore holds at most 500 unexpired rows from one window, and at most 1,000 across the turn of two windows, half of the 2,000 rows that all networks share. An IPv4 address keeps its limit of 60.

500 in 10 minutes is 72,000 a day. A company or a mobile carrier's subscribers behind one /48 stay far below that, because a person connects an app once and not repeatedly.

**Alternative: count the live rows per network.** This would be exact, but the pending row does not record a network, so it needs a new column, an index and a migration. The rate-limit store needs none. The cost is that the limit counts requests and not live rows: an approved request, or one refused after the check, counts until its window ends.

### The owner's browser session issues an access-log code

The `issue` action accepts the same principals as the other owner routes: a browser session, or the token of a connected app. No shipped tool and no documented flow issues a code with a token; the access log page is the only caller. The action therefore checks that the principal is a session, as the export routes do for their owner-only steps. The refusal has its own error code, which names the page that makes a code.

### App pages are not shown inside other pages

`next.config.ts` sends `Content-Security-Policy: frame-ancestors 'none'` for every page in `PRODUCT_APP_PAGES`, under `/exomem/` and at the root. `X-Frame-Options: DENY` says the same to a browser without `frame-ancestors`. The rules read the page list, so a new app page gets the headers without another edit.

The email previews keep working: they load their content through `srcdoc` inside an app page and do not load an app page. The public pages, the blog, the API and the files keep their headers.

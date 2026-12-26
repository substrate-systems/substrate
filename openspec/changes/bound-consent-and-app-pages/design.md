## Decisions

### The authorize route limits starts per network

An office behind one IPv4 address or one IPv6 /64 shares the existing limit of 60 starts in each fixed 10-minute window. Networks that share an IPv6 /48 also share a limit of 500 starts in the same window. The route counts a start towards the /48 limit only if it passes the /64 check. Retries count. If the route refuses a start, the person can try again after the window ends.

The aim is to keep one /48 to about half of the shared pending rows. Starts in adjacent windows can leave rows in the table at the same time. Each row's 10-minute lifetime starts after the route counts the request, so the exact share can vary.

**Alternative: count the live rows per network.** This would be exact, but the pending row does not record a network, so it needs a new column, an index and a migration. The rate-limit store needs none. The cost is that the limit counts requests and not live rows: an approved request, or one refused after the check, counts until its window ends.

### The owner's browser session issues an access-log code

The `issue` action accepts the same principals as the other owner routes: a browser session, or the token of a connected app. No shipped tool and no documented flow issues a code with a token; the access log page is the only caller. The action therefore checks that the principal is a session, as the export routes do for their owner-only steps. The refusal has its own error code, which names the page that makes a code.

### App pages are not shown inside other pages

`next.config.ts` sends `Content-Security-Policy: frame-ancestors 'none'` for every page in `PRODUCT_APP_PAGES`, under `/exomem/` and at the root. `X-Frame-Options: DENY` says the same to a browser without `frame-ancestors`. The rules read the page list, so a new app page gets the headers without another edit.

The email previews keep working: they load their content through `srcdoc` inside an app page and do not load an app page. The public pages, the blog, the API and the files keep their headers.

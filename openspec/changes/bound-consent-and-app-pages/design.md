## Decisions

### The authorize route limits starts per network

An office behind one IPv4 address or one IPv6 /64 shares the existing limit of 60 starts in each fixed 10-minute window. Networks that share an IPv6 /48 also share a limit of 500 starts in a fixed 10-minute window, which leaves room for eight /64 networks at their own full limit. The route counts a start towards the /48 limit only if it passes the /64 check. Retries count. If the route refuses a start, the person can try again after that window ends.

The cost: separate customers can share a /48, for example on one mobile carrier, so busy neighbours can delay each other's new connections. Connected apps are not affected.

**Alternative: count the live rows per network.** The pending row does not record a network, so it needs a new column, an index and a migration. The rate-limit store needs none. The cost is that the limit counts requests and not live rows: an approved request, or one refused after the check, counts until its window ends.

### The owner's browser session issues an access-log code

The `issue` action takes only the owner's browser session, as the export routes do for their owner-only steps. The access log page is its only caller. The code is written in one step with a check that the session is still open, and the session row stays locked for that step. The refusal has its own error code, which names the page that makes a code.

### Pages are not shown inside other pages

`next.config.ts` sends `Content-Security-Policy: frame-ancestors 'none'` with every page of the site. `X-Frame-Options: DENY` says the same to a browser without `frame-ancestors`. One rule for the whole site covers a new page without another edit.

**Alternative: only the app pages.** A link from a public page to an app page can open it in the same document, and the browser then applies the headers of the public page. So both kinds need the headers.

The email previews keep working: they load their content through `srcdoc` and do not load a page. No page of the product shows one of these pages inside its own. An outside tool that shows the site in a frame, such as a heatmap viewer, cannot do so.

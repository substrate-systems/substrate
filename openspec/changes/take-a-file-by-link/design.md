## Context

The Evermatter change `take-a-file-by-link` fixes the link, the answers, the page's rules and the times. This text says only how the gateway keeps them. The gateway runs as one process, holds no store of its own for links, and reads a login in the database.

## Decisions

### D1. The pass

The pass is 160 hexadecimal digits:

| Part | Bytes |
|---|---|
| random nonce | 12 |
| encrypted: end time | 4 |
| encrypted: grant id | 16 |
| encrypted: family id | 16 |
| encrypted: first half of the SHA-256 of the login's origin | 16 |
| authentication tag | 16 |

It is AES-256-GCM. The key comes from the key that the gateway already signs with: an Ed25519 signature over a fixed label, hashed to 32 bytes, as for download tickets. So no new secret is kept. The label is part of the authenticated data. A random nonce is safe here up to about four thousand million passes for one key.

The pass ends 8,700 seconds after it was made: the contract's least of 8,400, and a margin of five minutes.

The gateway opens a pass before it asks the database. A pass that was changed, ended or made with another key costs no query. Then it reads the login by grant and family, and compares the origin: tenant, cell, app, grant, family and resource. So a login that was ended, or a memory that moved to another cell, gives `ended`.

A cell gets a pass with each attempt of an MCP request, when `EVERMATTER_CLOUD_UPLOAD_PAGE_PASS` names it, uploads are on for it and the caller is a person's app, by the same rule as the route capsule today. The list is a JSON array, as in `EXOMEM_CLOUD_UPLOAD_CELL_IDS`. A value that cannot be read counts as `off` and is logged by the setting's name; it never throws, because the gateway reads its configuration on every request. The setting only decides who gets a pass: the gateway opens every genuine pass, whatever the setting says. A service credential gets none. The gateway removes `Evermatter-Upload-Page` from everything that a client sends.

Alternatives:

- **A signed token.** Shorter code, but its holder reads the ids in it.
- **A row for each link.** A shorter link, but one write for each request, or a new call from the cell.

### D2. Which token it is

`POST /upload` looks at the bearer's prefix. `evermatter-upload-page:` goes the way of this change, and everything else goes the way of today without a change. The gateway passes only `evermatter-upload-page:<secret>` on. The pass never reaches the cell with a send or a read, and neither pass nor secret is logged.

### D3. Before the first byte

In this order, each with the contract's answer:

1. no usable pass, or its login has ended: `ended`
2. a declared size above the gateway's limit for one request: `too_large`, with 104,857,600 bytes as the limit, which leaves room for the form around the file
3. the rate limit of the pass, then that of the login, a cell that takes no write now, or no free place for a send: `busy`
4. no connection to the cell: `busy`
5. any other failure before the first byte, such as a failed lookup, or a server that is full or draining: `busy`

Uploads that are off for the cell give `ended`. A read answers `ended` for the same reasons as a send, and otherwise `unknown` with 503. A read still asks a cell that takes no write now, because the cell can answer it. `server.ts` knows a page request by its path and its bearer's prefix before it checks its own places, so these answers have the contract's form too.

Page sends have places of their own: 64 in the process and 4 for one customer. They do not use the slots of calls, because a send may hold its place for an hour. Status reads have a second small pool, 32 and 4, and end after 60 seconds with `unknown` and 503. Both count against a rate limit of their own, 60 requests a minute for one login. So somebody who holds a link uses up neither the slots nor the limit of the person's apps. The gateway logs when the places for sends are full, with the ids of the cells that hold two or more.

One pass has less than its customer: 20 requests a minute, counted before the login's limit, and two sends at once. A pass lives longer than its link, and a send that brings headers and no byte holds a place without reaching the cell, which alone knows that a link is used or has ended. So without these limits one old link could stop every other link of its person. The gateway counts by a digest of the pass and not by the secret, because a caller can invent secrets but no pass. For one send the page asks at most 14 times in a minute: the send, and thirteen reads when its waits start again twice. The links that one call of an assistant makes share a pass, and so these limits.

### D4. After the first byte

The gateway notes when the first byte of the body goes to the cell. From then on it gives the cell's answer. It reads at most 64 KiB. It takes the answer only when it is JSON, its `state` is one that the contract allows on this route, `text` is a string, `again` is a boolean and `max_bytes`, if present, is a positive whole number.

The page shows the text as Evermatter's own, and a cell can be hostile. So no sentence of a cell goes out. The gateway builds the sentences that the contract allows for the state and `again`, with the limit from `max_bytes` and each of the contract's reasons. A text that is none of them is replaced by the contract's sentence, with the reason `other` where one is needed, and with the gateway's limit where the cell gave none. An `again` that no row of the state has becomes the row's. The state stays in each case, so a newer cell's wording never hides a saved file. A hostile cell can still give a false state, limit or reason about its own file.

It passes on the four fields and the cell's HTTP status, when the contract gives that status to the state: for a read 200, 410 or 503; for a send the table's; for `not_saved` on a send any from 400 to 599 except 408. The page needs the status: `unknown` with 503 means that nothing was found out, and `unknown` with 200 is about a file that was sent. With `busy` it also passes on `Retry-After`. Everything else makes the answer unreadable. Then a send says `unknown` with 202, and a read `unknown` with 503.

It does not look at the login again after the send. The cell decides, and an answer "ended" about a file that was saved would be false.

### D5. Times

- A send that is not complete and brings no byte for 60 seconds ends. So does a send that is not complete 3,600 seconds after its request began. Both limits end with the last byte; after it, the timeout for a cell's answer applies, and its end gives `unknown`. At one of these two limits the gateway ends the request to the cell, which keeps nothing, and answers `unknown`. The page reads the status and learns from the cell that the file did not arrive completely.
- Node ends any request body after a time that holds for the whole server, and answers 408. A browser may repeat a request after a 408, and the repeat would count as a second send. So the server's time becomes 3,660 seconds, which no page send reaches, and each request that is not a page send gets today's 900 seconds from a timer of its own. MCP keeps its 120 seconds.
- A release gives running requests 25 seconds. A longer send breaks off, and the page offers a second one.

### D6. The page

The page is the personal server's page, with its script, style and headers. Two things differ. First, the personal server writes its size limit into the page, and this page takes it from the cell's answers (`max_bytes`) and writes it by the contract's `limit_text`, because one page serves every cell. Second, once a tab has sent a file, this page says that it arrived only when the answer to that send is `saved` or `held`, and it shows the sentence of `unknown` for `arriving` and `saving`. A send that meets a running one leaves no file, and a status read speaks of the link and not of a tab's file. So when a later read says `saved` or `held`, the page shows the sentence of `used`, which asks the person to check with the assistant. This is also what a person sees whose own send was saved but whose answer was lost or whose page was loaded again, because the page cannot tell the two cases apart. The personal server's page does not have this rule yet, and Evermatter's spec still asks for "Saved" after a lost answer; task 5.4 brings the two together. One case needs the cell: while the link's first file is held, a cell of today also answers `held` to a second send, whose own file it did not take. The cell has to answer `used` there, so links for everyone wait for that (task 5.3). The routes write the contract's headers themselves, as the icon's route does, because the server's common answer replaces `Cache-Control`. The gateway builds it once from the contract copy. It is the same bytes for every link, and its security policy admits exactly its own script and style.

The repository keeps a copy of the contract file. The drift check that compares the other contract copies with Evermatter's main branch each Monday compares this one too. It is the first contract that shipped code reads, so the container image must hold it.

## Risks

- A link works for who holds it: one file in, nothing out. That is the contract's decision.
- Two links from different calls for each of 16 customers, or one for each of 32, are enough to hold all 64 places, also without a byte of a file. Others then read `busy`. A send without a byte frees its place after 60 seconds, but a link can take it again until its pass ends. The log line names the cells. Ending those logins stops new sends; running ones end within the hour, or with a restart.
- One link can still hold two of its customer's four places. Two links from different calls can hold all four, and three can use up the login's 60 requests a minute. Then the person's other links answer `busy`, and nothing is lost. Ending the login ends its links. One link can also hold all four read places while the cell does not answer; each ends after 60 seconds.
- A person who sends several files at once by links from one call can reach that pass's limits. A send then says `busy`, and the same link takes the file later. A status read then says `unknown`, so the page can say that Evermatter cannot be reached, or after a send that the result is not known yet.
- After two sends by one link, the reason in `not_saved` can be about the other file. The page offers the send again when the link still takes one.
- A tab that has sent nothing shows what became of the link's file. A person who sent from another tab and opens the link again can read "Saved" about the other file.
- The edge has one time for every route. The gateway's timers bound only requests that reach it. A client that sends its headers slowly can hold an edge connection for an hour instead of 15 minutes. This extends the risk that the edge's runbook accepts.

## Outcome check

On the test memory, from a phone: a photo by one link is saved with the assistant's title, the page says "Saved", and the assistant's status read agrees. Then the same with a file whose send is cut in the middle, and with a link that has ended. From each chat app's own browser: whether the file list opens, and that "Copy link" leads to the phone's browser where it does not.

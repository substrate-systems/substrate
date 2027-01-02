## Why

A person who chats on a phone has a photo or a PDF that only their device can reach. The assistant cannot send it, and today it can only point to Home, where the file loses the title and reason that the assistant would give it.

The memory server can give a link for one file. On Cloud it gives none yet, because the gateway makes no pass and serves no page. This change adds the gateway's half. The server's half is the change of the same name in the Evermatter repository, and both halves keep one contract file, `contracts/upload-page-v1.json`.

## What Changes

- The gateway gives each cell a pass with every request of a person's app. The cell puts it into the links that it makes. The pass is encrypted, names the login and ends by itself.
- The gateway serves one page at `GET /upload/send`. It shows the contract's sentences, sends one file and says what became of it.
- `POST /upload` takes the page's token as well as today's ticket. `GET /upload/send/status` is new.
- One send may run for 60 minutes. It ends after 60 seconds without a byte. Every other request keeps its limit of 15 minutes or less.
- The gateway answers a page in the contract's own form. Once it has passed on a byte of the file, it never says that the file was not saved unless the cell says so.

## What it replaces

Nothing is removed. An app that sends a file itself keeps its ticket, and Home keeps its own way to add files of any size.

## Impact

- Code: `src/exomem-gateway`, its container image, the contract copy and its drift check.
- Setting `EVERMATTER_CLOUD_UPLOAD_PAGE_PASS`: `all`, `off` or a JSON array of cell ids. Without it the gateway sends no pass. The platform chart renders it together with the edge's two new routes, so no link is given out before the edge can open it. The first release names one test cell.
- The edge must let a request take 3,720 seconds, which is above the gateway's own 3,660. The Evermatter change raises the chart's check from 900 to 3,720 and corrects its runbook. Setting the value restarts the edge, which is a short outage.
- Undo: set `EVERMATTER_CLOUD_UPLOAD_PAGE_PASS` to `off`. Replies then give the Home link, and links that are out still work. The gateway's previous image may run 8,700 seconds later, when the last pass has ended.
- Not in this change: a link for several files, files above the size of one request, and a page in a second language.

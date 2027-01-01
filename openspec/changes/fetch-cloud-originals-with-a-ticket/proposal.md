## Why

An assistant with a shell cannot fetch a saved original from Evermatter Cloud without a browser sign-in. An assistant without a shell keeps the link that it gives the person today. The gateway's `/download` admits only an OAuth access token, which the assistant's shell does not hold, or the web app's browser ticket.

The Evermatter change `fetch-cloud-originals-with-a-ticket` lets a cell hand the assistant a short-lived ticket for one file. This change is the gateway's part.

## What Changes

- The gateway sends a ticket key with each MCP request of an OAuth login that it forwards to a cell with uploads on.
- `GET /download` admits an agent ticket in the `Authorization` header, beside the OAuth token and the browser ticket.
- An agent ticket takes the browser ticket's checks after admission: the live login, the rate limit, the media pool and the cell state. Agents have four media slots and a rate limit of their own per customer, beside the browser's.
- The gateway's tests and the drift workflow cover the shared fixture `cloud-download-ticket-v1.json`.

The wire contract has one home: `openspec/changes/fetch-cloud-originals-with-a-ticket/design.md` in the Evermatter repository. This change does not repeat it.

## Capabilities

### Modified Capabilities

- `exomem-hosted-gateway`: two requirements on `/download` admit the agent ticket, and new requirements cover the key header and the ticket's checks.

## Impact

- `src/exomem-gateway/cloud-origin.ts`, `src/exomem-gateway/cloud-handler.ts`, their tests, `contracts/`, and the drift workflow.
- One gateway release. No database change, no new secret and no web app change.
- The gateway ships before the cells. A cell that does not know the header ignores it.
- **Archive order.** This change archives after `bridge-cloud-agent-uploads` and `add-cloud-media-access`, because it modifies requirements that those changes add.
- **Wording in one unarchived delta is corrected in place.** In `lock-cloud-identity-rows-and-record-issuance`, the stored-row requirement now names the browser ticket, which is the ticket it was written for.

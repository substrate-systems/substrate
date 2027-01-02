# Test inbox Worker

This Cloudflare Email Worker receives mail for the test addresses in `wrangler.jsonc` and keeps each message for 24 hours in Workers KV. The production sign-in proof (`e2e/production-sign-in/`) reads sign-in codes from it.

The Worker keeps the recipient, the From address, the envelope sender, the subject, the date and the text body of each message. The list route shows the From address, which names the site's sender; the envelope sender is the mail provider's bounce address. The Worker reads no authentication verdict, so a forged From address is stored as sent: forged mail that claims the site's sender makes the proof type a wrong code and fail, and cannot sign anyone in. It keeps no HTML and no attachments, and it rejects mail for any other recipient. Email Routing subaddressing is on for the zone, so `signin-test+run1@evermatter.ai` reaches the Worker and gets its own inbox.

The operations runbook (`docs/runbooks/exomem-cloud-operations.md`, "Production sign-in proof") holds the proof's rollout, threat model and secret rotation.

## Read messages

Both routes need `Authorization: Bearer <token>`. The token is the Worker secret `INBOX_TOKEN`. The same value is the BWS key `SUBSTRATE_TEST_INBOX_TOKEN` and the secret `TEST_INBOX_TOKEN` of the GitHub environment `production-sign-in`.

- `GET /v1/inbox/<address>` lists the newest 20 messages, newest first.
- `GET /v1/inbox/<address>/<id>` returns one message with its text body.

## Deploy

1. Run `npm ci` in this directory.
2. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the account that owns the zone.
3. Run `npx wrangler deploy`.

Wrangler also creates the Email Routing rule for each entry in `addresses`. It changes only rules that route to this Worker.

## Add a test address

1. Add the address to `addresses` and to `vars.TEST_ADDRESSES` in `wrangler.jsonc`.
2. Deploy as above.

## Remove

1. Remove the routing rule that sends mail to `evermatter-test-inbox` (Email Routing, "Routing rules").
2. Run `npx wrangler delete evermatter-test-inbox`.
3. Delete the KV namespace `evermatter-test-inbox`.

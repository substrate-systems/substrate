# Exomem Cloud — Substrate Operator Runbook

Substrate is the account, entitlement, OAuth and billing control plane for
Exomem Cloud. It admits owners, takes payment through Paddle, and records each
tenant's cell row and its `desired_state`. Exomem's cellctl creates and runs
the cells; the Substrate gateway passes MCP traffic to them. This runbook
covers the Substrate side. The Cloud design is the OpenSpec change
`adopt-exomem-cloud-plain-cells`; directory reviewer access has its own
runbook, `exomem-cloud-reviewer-access.md`.

## Substrate configuration

Set secrets in every Vercel environment that can run an Exomem route, then
redeploy. The exceptions are `EXOMEM_CLOUD_GRANT_SIGNING_KEY` and
`EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY`: set them in Production only, because
a Preview build runs unreviewed branch code that could read the keys and mint
grants. Never reuse a cell credential as a control-plane secret.

| Variable                                                                                                                                                                                                                                                                                                                   | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                                                                                                                                                                                                                                                                             | Postgres connection used by migrations and product-scoped rows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `EXOMEM_PUBLIC_BASE_URL`                                                                                                                                                                                                                                                                                                   | On the web app, the browser origin of sign-in, consent, the email links and Home: `https://substratesystems.io` until sign-in moves to the product host, then `https://evermatter.ai`. It picks no MCP issuer: each app host's authorization-server metadata names that host's own issuer. The gateway keeps `https://substratesystems.io` as its web-API base, which answers without a redirect. Credentials, query, fragment and non-root paths are rejected, and there is no request-derived fallback. Development HTTP is loopback-only.                                            |
| `EXOMEM_ADMIN_TOKEN`                                                                                                                                                                                                                                                                                                       | At least 32 random bytes, known only to operators. Protects the operator API and page.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `EXOMEM_CONTROL_PLANE_KEY`                                                                                                                                                                                                                                                                                                 | Exactly 32 random bytes as unpadded base64url, on the web app and the gateway. Seals OAuth continuations and queued email payloads, and keys rate-limit buckets. A production web deploy fails without it.                                                                                                                                                                                                                                                                                                                                                                              |
| `EXOMEM_CLOUD_MCP_URL`, `EXOMEM_CLOUD_MCP_PATH`                                                                                                                                                                                                                                                                            | The Cloud MCP resource URL and its path on the gateway. The web app and the gateway must name the same resource. A missing value fails OAuth closed. Change the URL only in the deploy that removes its host from `EXOMEM_CLOUD_MCP_URLS`.                                                                                                                                                                                                                                                                                                                                              |
| `EXOMEM_CLOUD_MCP_URLS`                                                                                                                                                                                                                                                                                                    | Optional: the accepted resource URLs, newest first, comma-separated, each written as `https://host/path` on the gateway path and including `EXOMEM_CLOUD_MCP_URL`. The web app and the gateway carry the same list; deploy the web app first. A bad list fails the web build and the gateway's startup check. Unset, `EXOMEM_CLOUD_MCP_URL` is the only resource.                                                                                                                                                                                                                       |
| `EVERMATTER_SITE_ORIGIN`                                                                                                                                                                                                                                                                                                   | Optional: the product site's bare HTTPS origin. Set, the public product pages serve at its root, their `/exomem` paths on the company site redirect there, and app pages redirect to `EXOMEM_PUBLIC_BASE_URL`'s host. Once `EXOMEM_PUBLIC_BASE_URL` names this origin, the app pages and every app link the web app sends use its root. On the gateway it must equal the web app's value: it gives an MCP host under it this origin's issuer, the startup check refuses such a host without it, and tool replies link Home on it. Set it only once the origin serves TLS.               |
| `EXOMEM_CLOUD_CELL_TOKEN_KEY`                                                                                                                                                                                                                                                                                              | Gateway only: 32 bytes as hex, used to derive each cell's bearer. The web app does not need it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CRON_SECRET`                                                                                                                                                                                                                                                                                                              | Vercel-only bearer for unrelated daily and weekly jobs. Never install it in the K3s scheduler.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `EXOMEM_HOSTED_SCHEDULER_SECRET`                                                                                                                                                                                                                                                                                           | Dedicated active bearer shared only by the two Exomem scheduled routes and the K3s scheduler.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `EXOMEM_HOSTED_SCHEDULER_SECRET_PREVIOUS`                                                                                                                                                                                                                                                                                  | Optional Vercel receiver-only overlap during rotation. Absent in steady state and never installed in K3s.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `EXOMEM_HOSTED_ALERT_TOKEN_SHA256`                                                                                                                                                                                                                                                                                         | SHA-256 of the scheduler alert receiver capability for `/api/exomem/alerts/[token]`. Unset means the endpoint answers `404`. Only the digest belongs here.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `EXOMEM_HOSTED_ALERT_TOKEN_SHA256_PREVIOUS`                                                                                                                                                                                                                                                                                | Optional receiver-only overlap during alert capability rotation. A malformed value is ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `EXOMEM_KEY_WATCHER_ALERT_TOKEN_SHA256`                                                                                                                                                                                                                                                                                    | SHA-256 of the object-store key watcher's own capability. It may report only job `b2-key-watcher`, and the scheduler capability may never report that job. Setting it enables the daily `KEY_WATCHER_STALE` check (`/api/cron/exomem-key-watcher`), which runs daily and fires when the last run is more than a day old.                                                                                                                                                                                                  |
| `EXOMEM_KEY_WATCHER_ALERT_TOKEN_SHA256_PREVIOUS`                                                                                                                                                                                                                                                                           | Optional overlap during key-watcher capability rotation. A malformed value is ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `EXOMEM_WHATS_NEW_OPENROUTER_API_KEY`                                                                                                                                                                                                                                                                                      | The OpenRouter key for the monthly What's new ranking (`/api/cron/whats-new-digest`), one model call a month. Unset leaves the month waiting in "model not configured" on the approval page (`/exomem/operator/whats-new`), and no call is made. `EXOMEM_WHATS_NEW_OPENROUTER_BASE_URL` overrides the API address (default `https://openrouter.ai/api/v1`) and is unset in production. Give the key its own small credit limit in OpenRouter, because a month with a persistently bad answer can cost two calls a day.                                                                  |
| `EXOMEM_WHATS_NEW_MODEL`                                                                                                                                                                                                                                                                                                   | Required. An OpenRouter model id that supports structured outputs; choose a low-cost, non-reasoning one, because reasoning tokens count against the answer's token limit. Unset leaves the month waiting in "model not configured", like a missing key. A change of this name, of the model the API reports, of the provider that served it, or of the prompt restarts the measurement that can lift the operator's approval; a model with one provider keeps the measurement steady.                                                                                                   |
| `EXOMEM_WHATS_NEW_PROVIDER`                                                                                                                                                                                                                                                                                                | Optional. An OpenRouter provider name that serves every ranking call, with no fallback. Set it to keep the measurement on one provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EXOMEM_WHATS_NEW_GITHUB_TOKEN`, `EXOMEM_WHATS_NEW_GITHUB_API_URL`                                                                                                                                                                                                                                                         | Required to build a month. A read-only token for Evermatter's public releases and the API address (default `https://api.github.com`). Unset makes no GitHub call: the month waits in "GitHub token not configured", the daily route answers 503, and the approval page says so.                                                                                                                                                                                                                                                                                                         |
| `EXOMEM_WHATS_NEW_FIRST_MONTH`                                                                                                                                                                                                                                                                                             | Required to build a month. The first month the daily route builds, as `YYYY-MM`. Choose a month whose every release carries its notes file; any month from November 2026 does. A month whose release lacks the file waits and names that release. Unset builds nothing, and the approval page (`/exomem/operator/whats-new`) says so.                                                                                                                                                                                                                                                   |
| `EXOMEM_WHATS_NEW_UNSUBSCRIBE_KEY`                                                                                                                                                                                                                                                                                         | Required to send a month. The key that signs the digest's unsubscribe links: exactly 32 random bytes as unpadded base64url, on the web app only, and never the control-plane key. Unset queues nothing, and the approval page says so. Rotate it with `EXOMEM_WHATS_NEW_UNSUBSCRIBE_KEY_PREVIOUS` (see "Monthly What's new email"). A key that is set but malformed queues nothing, and so does a malformed `..._PREVIOUS`. Generate it as the control-plane key is generated (see "External scheduler").                                                                               |
| `EXOMEM_WHATS_NEW_DAILY_LIMIT`                                                                                                                                                                                                                                                                                             | Required to send a month. The most digests sent in any 24 hours, a positive integer. Choose it as "Monthly What's new email" says: at most the provider's daily allowance, less the canary's share and the busiest day's other mail. A larger month sends over several days. Unset or malformed queues nothing. Owners not queued by the end of the month after theirs get no digest. The approval page shows each of these.                                                                                                                                                            |
| `EXOMEM_CLOUD_DEPLOY_ALERT_TOKEN_SHA256`                                                                                                                                                                                                                                                                                   | SHA-256 of the release automation's own alert capability. It may report only job `cloud-deploy`, and no other capability may report that job. It runs on each release and once a day. No missed-run check watches it.                                                                                                                                                                                                                                                                                                                                                                   |
| `EXOMEM_CLOUD_DEPLOY_ALERT_TOKEN_SHA256_PREVIOUS`                                                                                                                                                                                                                                                                          | Optional overlap during cloud-deploy capability rotation. A malformed value is ignored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EXOMEM_DEPLOY_TOKEN`                                                                                                                                                                                                                                                                                                      | Production only. The release automation's token, separate from `EXOMEM_ADMIN_TOKEN`. It reads the rollout view and sets `cellImage` with its `release`, and nothing else. Seed the image history before you set it. See "Cloud releases" below.                                                                                                                                                                                                                                                                                                                                         |
| `EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY`                                                                                                                                                                                                                                                                                       | The repository that new cell images publish to, `ghcr.io/substrate-systems/evermatter`. Substrate accepts a fleet or cell image only as `<repository>@sha256:<digest>`.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY_PREVIOUS`                                                                                                                                                                                                                                                                              | Optional. The repository of releases published before the image moved, `ghcr.io/artexis10/exomem`, so a rollback to one of them is accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `EXOMEM_HOSTED_ALERT_RECIPIENT`                                                                                                                                                                                                                                                                                            | Alert address. Production sets `alerts@substratesystems.io`; unset falls back to `founder@substratesystems.io`, so a missing value never drops an alert. The receiver emails an alert when its state changes, and again when its job reports it as active more than 23 hours after the last email. The K3s scheduler reports only changes, so its alerts email once.                                                                                                                                                                                                                    |
| `BREVO_API_KEY`                                                                                                                                                                                                                                                                                                            | Delivers invite, magic-link, deletion-confirmation, cancellation and alert email.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`                                                                                                                                                                                                                                                                                  | `BREVO_SENDER_EMAIL` is required: the verified default sender for mail that names none (Endstate claim and webhook mail). Exomem mail passes its own sender. `BREVO_SENDER_NAME` is optional.                                                                                                                                                                                                                                                                                                                                                                                           |
| `BREVO_API_BASE_URL`                                                                                                                                                                                                                                                                                                       | Unset in production, which sends to `https://api.brevo.com/v3`. Tests point it at a stand-in. The API key goes to this host.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BREVO_WEBHOOK_TOKEN`                                                                                                                                                                                                                                                                                                      | Web app only. The bearer token that `POST /api/webhooks/brevo` requires from Brevo. Unset, the route answers `503` and stores nothing. See "Email delivery" below.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `EXOMEM_HEALTH_START_CANARY_EMAIL`                                                                                                                                                                                                                                                                                         | Web app only. The address the email health proof starts a sign-in with every 30 minutes. It must have no Exomem account, be on our own domain, and be accepted and dropped by the mail host. Unset or not an email address, the email proof fails. See "Functional health" below.                                                                                                                                                                                                                                                                                                       |
| `EXOMEM_HEALTH_CANARY_QUEUE_SECONDS`                                                                                                                                                                                                                                                                                       | Web app only. How long after its due time Brevo must have accepted the previous canary email. Default 60. A positive whole number of seconds.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `EXOMEM_HEALTH_CANARY_DELIVERY_SECONDS`                                                                                                                                                                                                                                                                                    | Web app only. How long after accepting the previous canary email Brevo must have reported it `delivered`. Default 600. A positive whole number of seconds.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PADDLE_ENVIRONMENT`, `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`                                                                                                                                                                                                                                                            | One matching Paddle environment, merchant API key and webhook-verification secret. Keep them configured after new checkout stops, so existing paid accounts can reconcile, manage billing and delete safely.                                                                                                                                                                                                                                                                                                                                                                            |
| `NEXT_PUBLIC_PADDLE_CLIENT_TOKEN`, `NEXT_PUBLIC_PADDLE_ENVIRONMENT`                                                                                                                                                                                                                                                        | Browser checkout token and the same environment as the merchant configuration. A mismatch fails closed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EXOMEM_PADDLE_CATALOG_ENVIRONMENT`, `EXOMEM_PADDLE_PRODUCT_ID`                                                                                                                                                                                                                                                            | The environment and the Exomem product that the server selects.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `EXOMEM_PADDLE_PRICE_ID`                                                                                                                                                                                                                                                                                                   | The price that checkout charges and Home shows. This is the new-checkout gate: remove it to stop new checkout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `EXOMEM_PADDLE_DUNNING_DAYS`                                                                                                                                                                                                                                                                                               | Days that Paddle retries a failed payment, as set in payment recovery. Home shows "read-only until" as the failed-payment start plus these days. Unset or outside 1 to 365, that date is unknown.                                                                                                                                                                                                                                                                                                                                                                                       |
| `EXOMEM_PADDLE_FRIEND_PRICE_ID`                                                                                                                                                                                                                                                                                            | The dedicated monthly friend price for this Paddle environment. Checkout uses this price without a discount; Paddle supplies localized amounts and tax.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EXOMEM_PADDLE_FRIEND_DISCOUNT_ID`                                                                                                                                                                                                                                                                                         | The legacy recurring friend discount. Existing subscriptions remain recognized; checkout uses it only while the dedicated friend price is unset.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `EXOMEM_TURNSTILE_SECRET_KEY`                                                                                                                                                                                                                                                                                              | Cloudflare Turnstile secret for "Start with your email". Unset, a secret that Cloudflare rejects, or a Cloudflare test secret in production leaves only the rate limits, and the web app logs `bot check unavailable` at error level.                                                                                                                                                                                                                                                                                                                                                   |
| `NEXT_PUBLIC_EXOMEM_TURNSTILE_SITE_KEY`                                                                                                                                                                                                                                                                                    | The matching Turnstile site key for the start form's widget.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `EXOMEM_SIGN_IN_PROOF_ADDRESSES`                                                                                                                                                                                                                                                                                           | Comma-separated test addresses that may skip the start form's bot check with the proof secret. Unset or empty turns the exemption off. See "Production sign-in proof".                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `EXOMEM_SIGN_IN_PROOF_SECRET`                                                                                                                                                                                                                                                                                              | The production sign-in proof's secret, from the `sign-in-proof-secret` binding in `contracts/bws-exomem-production-v1.json`. Unset or empty turns the exemption off.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `EXOMEM_SELF_SERVE_ADMISSION`                                                                                                                                                                                                                                                                                              | `waitlist` (default) or `open`. See "Start admission" below. An unset or unrecognized value reads as `waitlist`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR`                                                                                                                                                                                                                                                                                    | Start links that `open` mode hands out per hour, to newcomers and promoted people together. Unset or not a positive whole number reads as 5. See "Start admission" below.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `EXOMEM_CLOUD_EXPORTS_ENABLED`                                                                                                                                                                                                                                                                                             | `true` turns on the owner export once the cell controller packs exports; anything else is off. The landing and privacy pages read it at build time, so a change needs a redeploy.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `EXOMEM_CLOUD_EXPORT_STAGING_ENDPOINT`                                                                                                                                                                                                                                                                                     | The https origin of the protected exports' staging endpoint, the same value as the executor's `EXOMEM_EXECUTOR_STAGING_ENDPOINT`; protected export links on any other host, or with it unset, are refused.                                                                                                                                                                                                                                                                                                                                                                              |
| `EXOMEM_CLOUD_GRANT_SIGNING_KEY`                                                                                                                                                                                                                                                                                           | Production only; never set it in Preview or Development. Web app only: an Ed25519 private key in PEM form that signs the operation grant of each export and import request. Use a key apart from `EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY`, and give each cell only the matching public key. Unset, Substrate signs no grant, the request row keeps a NULL grant, and the cells log `grant_missing`. A value that is not an Ed25519 private key is logged by name only and treated as unset.                                                                                                  |
| `EXOMEM_CLOUD_RESTORE_EXECUTOR_SECRET`                                                                                                                                                                                                                                                                                     | Production only; never set it in Preview or Development. Web app only, with the same value in the platform restore executor and never in the cell controller: a secret of at least 32 printable ASCII characters, with no whitespace and no byte-order mark, that authenticates the executor's request for a restore permission, which `EXOMEM_CLOUD_GRANT_SIGNING_KEY` then signs. Unset, shorter or padded (write it without a trailing newline), `/api/exomem/cloud/restore-permissions` answers 404 and signs nothing.                                                              |
| `EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY`                                                                                                                                                                                                                                                                                  | Production only; never set it in Preview or Development. Web app only: an Ed25519 private key in PEM form that signs the deletion grant Substrate stores when it deletes a cell. Use a key apart from `EXOMEM_CLOUD_GRANT_SIGNING_KEY`, and give the Exomem executors only the matching public key, through their `cellDeletion.grantPublicKeys` value. Unset, a cell deletion still succeeds and stores no grant, and nothing purges the cell's backups or media. A value that is not an Ed25519 private key is logged by name only and treated as unset.                              |
| `EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY`                                                                                                                                                                                                                                                                                        | Gateway only: an Ed25519 private key in PEM form. When it is set, the gateway signs an origin proof on every `/mcp` request to every cell, and each cell needs the matching public key to check it. The key also makes the secrets behind agent download tickets, so a new key ends every open ticket; the agent asks for another. Artifact transport and uploads still need their own switches. A value that is set and is not an Ed25519 private key is logged by name only (`exomem_cloud_artifact_signing_key_invalid`, on the 1st, 2nd, 4th, 8th... load) and read as unset, so the cells report the requests as unproven. With artifact transport or uploads on, the same value fails the gateway configuration. |
| `EXOMEM_CLOUD_TRANSFER_TOOLS_ENABLED`                                                                                                                                                                                                                                                                                      | Gateway only. `true` serves `observe_transfer` and `transfer_memory` from the control plane. Needs gateway HTTPS egress (chart flag `cloudGateway.transferTools.enabled`). Anything else is off, the rollback.                                                                                                                                                                                                                                                                                                                                                                          |
| `EXOMEM_CLOUD_HOLD_BUDGET_SECONDS`, `EXOMEM_CLOUD_HOLD_INTERVAL_MS`, `EXOMEM_CLOUD_HOLD_JITTER_MS`, `EXOMEM_CLOUD_HOLD_RETRY_AFTER_SECONDS`, `EXOMEM_CLOUD_HOLD_MAX`, `EXOMEM_CLOUD_HOLD_MAX_PER_TENANT`, `EXOMEM_CLOUD_CONNECT_TIMEOUT_MS`, `EXOMEM_CLOUD_UPSTREAM_TIMEOUT_SECONDS`, `EXOMEM_CLOUD_UPSTREAM_IDLE_SECONDS` | Gateway only, all required: the gateway does not start without each one. The platform chart renders them from `cloudGateway.hold.*` and `cloudGateway.upstream.*`. See "The gateway hold" below.                                                                                                                                                                                                                                                                                                                                                                                        |
| `EXOMEM_CLOUD_UPLOAD_ENABLED`, `EXOMEM_CLOUD_UPLOAD_CELL_IDS`                                                                                                                                                                                                                                                              | Gateway only. `true` plus a JSON array of cell IDs serves Cloud upload handoffs for exactly those cells, signed with `EXOMEM_CLOUD_ARTIFACT_SIGNING_KEY`. Each selected cell needs the matching public key; see Exomem's `cloud-upload-handoff` runbook. The ingress must route `POST /upload` to the gateway. Anything else is off, the rollback. Artifact transport alone never enables uploads.                                                                                                                                                                                      |
| `EXOMEM_CLOUD_UPLOAD_ALL_CELLS` | Gateway only. Exactly `true`, with uploads enabled, selects every cell for upload and download handoffs; the cell ID list is not consulted but must still be a valid JSON array (the chart always renders it, `[]` when empty). Any other value is off. Set it only after the Exomem chart renders it (`cloudGateway.uploadAllCells`) and the canary has run a full upload and download. |
| `EXOMEM_CLOUD_UPLOAD_SESSIONS_ENABLED` | Gateway only. `true` serves resumable uploads when the gateway has an artifact signing key and upload cells. Route `/upload/sessions` and its child paths to the gateway. Follow Exomem's `cloud-upload-handoff` runbook to enable sessions on each cell and to roll back. |
| `EXOMEM_CLOUD_SOURCE_CONNECTION_CELL_IDS`, `EXOMEM_CLOUD_SOURCE_CONNECTION_ALL_CELLS` | Web app only. Home offers to connect ListenBrainz to the people on the cells in the first, a JSON array of cell IDs, or to everyone when the second is exactly `true`. Both unset is off, the default and the rollback. A list that is not a JSON array of cell IDs is off and logs `exomem_source_connection_cells_invalid`. Home needs `EXOMEM_CLOUD_HOME_CHANNEL_ENABLED` too. Turn it on only for cells that the artifact broker serves for ListenBrainz and whose collections are in the store: leave out a vault that still keeps them as files. Off hides the form; a live connection stays live, and its owner still sees it and can end it. To stop every fetch at once, use the broker's switch. After a rollback of the web app, the older version's account deletion leaves the person's rows in `exomem_source_connections` and `exomem_destination_switches`: delete them by hand. |
| `EXOMEM_CLOUD_SOUNDIIZ_CELL_IDS`, `EXOMEM_CLOUD_SOUNDIIZ_ALL_CELLS` | Web app and gateway, with the same value on both. They read like the two above. For the cells they name, Home offers the switch "Send playlists to Soundiiz", and the gateway signs a playlist for Soundiiz only while the person has the switch on. Both unset is off, the default and the rollback: the gateway signs no playlist and the cell says that it is not available. The gateway also needs the artifact signing key and the cell in its artifact cells. Run the grants script after migration 0127 and before you set it on the gateway: without the grant, the gateway cannot read the switch and refuses every playlist. An older gateway signs playlists without reading the switch. So put this gateway live before the artifact broker serves Soundiiz to any cell, and take Soundiiz out of the broker before you roll the gateway back. |
| `EXOMEM_STATUS_PAGE_URL`                                                                                                                                                                                                                                                                                                   | Optional, on the web app and the gateway. The https address of the public status page. The web app's "Status page" links, service-notice emails and the assistant's sentence point to it, and use `https://status.substratesystems.io` when it is unset. A value that is not https or is over 200 characters is ignored, with one `exomem_status_page_url_rejected` warning per process. See "Service notices" below.                                                                                                                                                                   |
| `OPENAI_APPS_CHALLENGE`                                                                                                                                                                                                                                                                                                    | Provider-issued single-line domain proof. Set it only in deployment configuration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `EXOMEM_MARKETPLACE_REVIEWER_ACCESS_ENABLED`                                                                                                                                                                                                                                                                               | Leave unset or `false`. See `exomem-cloud-reviewer-access.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `EXOMEM_CONNECTOR_SETTINGS_URLS`                                                                                                                                                                                                                                                                                           | Optional JSON object from client platform to the https page where its users manage connectors. The consent view offers it for "Connect after all" and setup for "Open". An unset or invalid entry keeps the address in `client-platforms.ts`; an invalid one also logs `exomem_connector_settings_invalid`.                                                                                                                                                                                                                                                                             |
| `EXOMEM_OAUTH_LAPSED_CONNECTOR_GRACE_HOURS`                                                                                                                                                                                                                                                                                | Optional. Hours after its metadata expired before the sweep retires a connector that held a grant. Default 336 (14 days). A value that is not a whole number of at least 1 fails the sweep.                                                                                                                                                                                                                                                                                                                                                                                             |
| `EXOMEM_OAUTH_IDLE_CLIENT_GRACE_HOURS`                                                                                                                                                                                                                                                                                     | Optional. Hours before the sweep retires a generic client that held a grant and now holds nothing, or a connector with no grant since it registered. Default 24. A value that is not a whole number of at least 1 fails the sweep.                                                                                                                                                                                                                                                                                                                                                      |
| `EXOMEM_OAUTH_REFRESH_IDLE_DAYS`                                                                                                                                                                                                                                                                                           | Optional. Days a connected app's refresh token stays valid unused. Every refresh renews it. Default 30, maximum 90. See "Connected-app sessions" below.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `EXOMEM_OAUTH_SESSION_MAX_DAYS`                                                                                                                                                                                                                                                                                            | Optional. Days from sign-in at which a connected app must authorize again, however active it is. Default 365, maximum 730. Applies to new sign-ins only.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `EXOMEM_OAUTH_REFRESH_REUSE_SECONDS`                                                                                                                                                                                                                                                                                       | Optional. Seconds after a refresh token is spent in which its own client may present it again and get a fresh pair. Default 604800 (7 days), maximum 2592000 (30 days). Unset reads as 604800; 0, or a value that is not a whole number, turns it off.                                                                                                                                                                                                                                                                                                                                  |

Rate-limit bucket identifiers are domain-separated HMACs under the control-plane
key, never plain hashes of email or IP addresses. The access-delivery job prunes
buckets older than the longest window plus one hour, in bounded batches.

## OAuth and client admission

The authorization server metadata is at
`/.well-known/oauth-authorization-server/api/evermatter/oauth`. The endpoints are
`/api/evermatter/oauth/authorize`, `/token`, `/register` and `/revoke`. The legacy
path `/api/exomem/oauth` serves the same endpoints and its own metadata, for
connections that discovered it. Both paths use one store, so a token or client
registration from either path works on both. No Evermatter host advertises the
legacy path. Each token is bound to one
resource by exact equality, and the Cloud accepts a token for any resource in
`EXOMEM_CLOUD_MCP_URLS` (`EXOMEM_CLOUD_MCP_URL` alone while that is unset). A grant always carries both
the read and the write scope. Each issuer names them in its own spelling: the
Evermatter path's metadata, token responses and `invalid_scope` message name
`evermatter.read` and `evermatter.write`, and the legacy path's name
`exomem.read` and `exomem.write`, as before. An MCP host's protected-resource
metadata and bearer challenge use the spelling of the issuer it names. Both
paths accept both spellings, and grants and tokens store the legacy names, so
existing connections keep working without new consent. The consent page shows
the Evermatter names. Token issuance requires a non-deleted cell row for the
tenant.

MCP bearer credentials belong only in the `Authorization` header. Never put
them in a URL, cookie, tool argument, log or cell header.

`EXOMEM_CONTROL_PLANE_KEY` has one envelope key and no key ID, so do not rotate
it in place. If it changes by accident, restore the exact old key before serving
traffic. Never rotate by deleting token, grant or family rows. Revoke a
compromised client family first. Use account-wide revocation only when every
client must re-authorize.

### Each MCP host's issuer

The gateway's protected-resource metadata names, for each MCP host, the issuer
of the app origin that the host sits under:
`https://exomem.substratesystems.io/mcp` names
`https://substratesystems.io/api/exomem/oauth`, and
`https://mcp.evermatter.ai/mcp` names `https://evermatter.ai/api/evermatter/oauth`.
The company host keeps the legacy path, because its connections hold that issuer.
The web app's authorization-server metadata names the issuer of the app origin
it serves on, and the base's issuer on any other host. Each metadata path names
its own path's issuer.

The gateway names an issuer that only a web build with the Evermatter path
serves. So deploy the web app before you roll a gateway image that names it.
Every gateway image built after that change names the Evermatter issuer, so the
next image that rolls, for any reason, carries the issuer change.

The gateway roll that names the Evermatter issuer is the rollback trigger.
Before it, no host names that issuer, so both rollbacks are free: roll the
gateway back first, then the web app. After it, a web build without the
Evermatter path is on the never-roll-back list below, because every connection
made since the roll loses its endpoints and must sign in again. A gateway
rollback after it stays allowed: it only re-advertises the legacy issuer, and
every token stays valid on both paths, so only clients that key their
registration by issuer and discover again are affected, as at the roll. A client discards
metadata whose issuer differs from the one the gateway named. So
`EVERMATTER_SITE_ORIGIN` must be equal on the web app and the gateway, where the
platform chart sets it from `cloudGateway.siteOrigin`. The gateway's startup
check (`validateGatewayEnvironment`) throws when a listed MCP host sits under no
app origin. A pod that throws never starts, so under the gateway Deployment's
RollingUpdate (`maxSurge` 1, `maxUnavailable` 0) the old pods keep serving and
the rollout stalls.

The app origins always include `https://substratesystems.io`, so a gateway
outside production must not serve an MCP host under `substratesystems.io`: that
host would name the production issuer. The chart has no values for another
environment today.

Once any connection exists on `mcp.evermatter.ai`, each of these rollbacks
breaks the issuer that the connection holds, and its client must sign in again.
Never roll back to any of these:

- a gateway image without the per-host issuer;
- a platform chart revision without `EVERMATTER_SITE_ORIGIN` on the gateway;
- a Vercel deployment built before the web deploy that carries the per-host
  authorization-server metadata, the checkout URLs of either app origin and the
  start tokens of either app host.
- once a gateway image that names the Evermatter issuer has rolled, a Vercel
  build without the `/api/evermatter/oauth` path.

The operator holds these bans; nothing enforces them, which is a known gap.
Neither Vercel Instant Rollback nor `helm rollback` can lock out one revision,
and the startup check stops only a new image from serving on a chart revision
without the value.

### Legacy OAuth path retirement

The web app records, per app origin, the last time the legacy token endpoint
issued tokens, in `exomem_oauth_legacy_token_use`. Only a successful code
exchange or refresh counts: revoke answers anyone, and any visitor can drive
authorize or register. The write runs after the response and moves
`last_seen_at` at most once an hour. A connection must refresh within the idle
window (`EXOMEM_OAUTH_REFRESH_IDLE_DAYS`), and a spent refresh token counts for
the reuse interval (`EXOMEM_OAUTH_REFRESH_REUSE_SECONDS`). So when the legacy
token endpoint issues nothing for the largest idle window or reuse interval in
effect for any still-live legacy token, plus one hour for the record's hourly
throttle, no live connection holds the legacy issuer.

These steps apply the disuse rule. The operator may instead choose a dated
cutover, which uses the same host check on a set date.

1. Note the time of the gateway roll that names the Evermatter issuer.
2. Take the largest idle window or reuse interval in effect for any still-live legacy token. A refresh token keeps the idle window set when it was issued, so include settings from before the roll.
3. Read the record, read-only:
   `SELECT app_origin, first_seen_at, last_seen_at FROM exomem_oauth_legacy_token_use ORDER BY app_origin;`
4. If the `https://evermatter.ai` row's `last_seen_at` is older than that window plus one hour, and the window has passed since the roll, gate the legacy path off on that origin. The extra hour covers the record's hourly throttle: the last legacy call can be up to an hour later than `last_seen_at`.

Gating off means a host check in the legacy handlers and the legacy metadata
route that stops serving `/api/exomem/oauth` on `evermatter.ai`. Do not delete
the route files under `src/app/api/exomem/oauth/`: the company origin serves
them to the connections made on the company MCP host. The legacy path on `https://substratesystems.io`
retires with the company MCP host (move-cloud-to-evermatter-hosts D2, not
before 2027-11-23), not by this rule. The expected result: the legacy path
stops on an origin only when no live connection still holds it there.

### Connected-app sessions

A connected app stays signed in through refresh tokens. Each refresh replaces
the token and renews its idle window, so an app that refreshes at least once
per `EXOMEM_OAUTH_REFRESH_IDLE_DAYS` (30 by default) never asks its person to
sign in again, until `EXOMEM_OAUTH_SESSION_MAX_DAYS` (365 by default) after the
sign-in. Then the person authorizes the app once more. A change to either
setting applies to the next token that Substrate issues. A family that exists
already keeps the ceiling it was issued with.

Each variable takes a whole number. An unset variable reads as its default. A
value that is not a whole number of at least the minimum (for example `off`,
`-1` or `Infinity`) reads as the default for the two day settings, and as 0 for
the reuse interval, which turns reuse off. A value above the maximum reads as
the maximum. Each such read logs a warning with the event
`exomem_oauth_session_config_invalid`, the variable name and the value used.
Check for it after a deploy that changes these variables.

Parallel sessions of one app often share one stored refresh token, and a reply
to a refresh can be lost. Both make a client present a token that Substrate has
already spent — sometimes hours or days later, when one process kept a copy
another process rotated. For `EXOMEM_OAUTH_REFRESH_REUSE_SECONDS` (seven days
by default) after the spend, such a presentation gets a fresh pair in the same
family, and Substrate logs `exomem_oauth_refresh_reused` with the client ID,
the family ID and `spend_age_seconds`, the token's age since its spend. The
family stays live. This applies only while the family and its grant are
unrevoked and the family is unexpired, and the same admission checks as a first
rotation apply.

After that interval the presentation is stale: the token is refused with
`invalid_grant` and the family is NOT revoked — sessions holding the family's
other tokens keep working. Substrate logs `exomem_oauth_refresh_reuse_stale`
with the client ID, family ID and spend age, metadata only. A spent token that
another client presents gets no tokens, and creates no token or grant row.

Know what the reuse interval gives away. The client ID is public and does not
authenticate the party that presents a token, so anyone who holds a refresh
token within the interval of its legitimate spend can use it:

- Each reuse starts an independent chain. That chain rotates and renews like any
  other, up to the session ceiling (365 days by default), and each minted
  refresh token still expires inside its own idle window.
- Nothing but revoking the family, or the grant through Disconnect, ends such a
  chain — a stale presentation refuses only itself.
- One spent token mints at most 64 children: the one its spend created, plus
  at most sixty-three reuses. This is a loop guard for a client stuck
  re-presenting one token, not a bound on a thief — every minted token fans
  out on its own spend, so only revoking the family or grant ends what a
  stolen token starts.

Set `EXOMEM_OAUTH_REFRESH_REUSE_SECONDS` to 0 to refuse every spent-token
presentation at once.

One or two `exomem_oauth_refresh_reused` events for a family match a lost reply
or a parallel session; a large `spend_age_seconds` matches a session that came
back after days away. A pinned client's ID is shared by every user of its
platform, so read the family ID. When one family keeps reusing and its owner
cannot explain it, revoke that family as described below. The owner ends a
sign-in themselves in Home: "Connected apps", then "Disconnect" beside the app,
which revokes the grant and every family under it.

#### Whether an app can still reach the Exomem

An app can reach its owner's cell only while at least one token family under
its grant is unrevoked and still holds a usable credential: an unconsumed,
unexpired refresh token, or — for a family issued without refresh — an
unrevoked, unexpired access token. The refresh token's `expires_at` is the
real idle window; the family row's own `expires_at` is only the session
ceiling the tokens are already capped by. A family whose last refresh token
expired a day ago is dead even though its row reads unexpired for months.
This one rule (`exomem_oauth_family_live_until`, migration 0089) decides
everywhere a sign-in state is read.

Home's "Connected apps" rows now say so: "signed in" while a family is live,
"signed out since `<date>`" (the day the last live family ended, by
revocation or by its last credential expiring) with the remedy "open `<app>`
and connect Exomem again", and "sign-in unknown" when the state cannot be
read — an unreadable state is never shown as signed in. A grant stays in the
list while it is unrevoked, so a signed-out app still offers Disconnect.

#### The sign-out email

When the last live family under a grant ends without the owner's action — a
replay revocation, the idle window or the session ceiling expiring, or an
operator family revocation — the OAuth lane of `exomem-reconcile` emails the
owner once per family: which app (the display name Home shows; a name the app
declares itself is marked as its own claim), when access ended, that nothing
the app saves reaches the Exomem until it reconnects, and to open the app and
connect Exomem again. The email goes through the normal outbox with delivery
evidence (see "Email delivery" below), and cancels at send time if the owner
disconnected or reconnected meanwhile or the account is gone.

The rules:

- The grant must have been used within the last 14 days
  (`exomem_oauth_grant_usage.last_used_at`); a quieter app gets no email.
- Owner disconnects (`owner_disconnected`), the client's own revocation
  (`client_revoked`) and account, cell or reviewer lifecycle endings
  (`lifecycle_deleted`, `cloud_cell_deleted`,
  `reviewer_credential_revoked`) send nothing.
- At most one email per grant per 24 hours. A durable marker row per family
  (`exomem_oauth_app_signout_notices`, migration 0089) makes the notice
  once-per-family under retries and concurrent sweeps; the sweep detects
  endings within a 25-hour lookback in batches of 100, and deletes markers
  older than 30 days, bounded per run.
- Marketplace reviewer tenants never get the email, and Home's own channel
  (a first-party client) cannot be the app it names.
- Each queued email logs the content-free event `oauth.app_signout.notified`
  with the tenant ID and `emailKind` `app_signout` — metadata only, no app
  names. The reconcile result's `oauth.signouts` carries `candidates` and
  `emailed`, or `null` when that lane failed (logged as
  `exomem-oauth: app sign-out notice lane failed`).

Rollback note: a rollback to a release without the `app_signout` email kind
drains queued notices as failed — the outbox claims each row, finds the kind
unregistered (`EMAIL_KIND_UNREGISTERED`) and settles it as failed. They are
not re-sent when the fixed release returns.

### Measure refresh-token reuse ages

The reuse window (`EXOMEM_OAUTH_REFRESH_REUSE_SECONDS`) is meant to shrink to
the longest reuse that clients actually need; its default is 7 days. The token table
already records each reuse: a refresh token's second and later children were
minted from the already-spent parent. This query reports, per app, how old the
spent token was at each reuse and how many rotations its session had missed. It
reads only sign-in metadata.

1. Set `since` to the first full day after the grace change deployed.
2. Run the query below with `psql "$DATABASE_URL" -v since=<YYYY-MM-DD> -f <file>`.
3. Propose a tighter window above the largest `p99_age` across apps, with margin.

The parent scan is unindexed on `consumed_at`; at current volume it finishes
well inside its 60-second timeout. Expected result: one row per app that reused
a token, with ages and missed-rotation counts.

```sql
-- Refresh-token reuse ages since the grace change. Read-only, metadata only.
-- A reuse is a refresh token's second or later child: the first child is the
-- ordinary rotation; each later one was minted from the already-spent parent.
-- Both measures read the children's created_at, the transaction-start clock:
-- the parent's consumed_at is clock_timestamp() after the rotation's locks,
-- so the first child always predates it and a window anchored on consumed_at
-- would drop that rotation from every count.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '60s';
WITH reuse AS (
  SELECT family.client_id,
         reuse_child.created_at - first_child.created_at AS age,
         (SELECT count(*) FROM exomem_oauth_refresh_tokens AS meanwhile
           WHERE meanwhile.family_id = parent.family_id
             AND meanwhile.created_at >= first_child.created_at
             AND meanwhile.created_at < reuse_child.created_at) AS rotations_missed
  FROM exomem_oauth_refresh_tokens AS parent
  JOIN exomem_oauth_token_families AS family ON family.id = parent.family_id
  CROSS JOIN LATERAL (
    SELECT created_at FROM exomem_oauth_refresh_tokens AS child
    WHERE child.parent_refresh_token_id = parent.id
    ORDER BY created_at LIMIT 1
  ) AS first_child
  JOIN LATERAL (
    SELECT created_at FROM exomem_oauth_refresh_tokens AS reuse_child
    WHERE reuse_child.parent_refresh_token_id = parent.id
    ORDER BY created_at OFFSET 1
  ) AS reuse_child ON true
  WHERE parent.consumed_at >= :'since'::timestamptz
)
SELECT coalesce(client.client_name, client.client_platform, client.admission_mode) AS app,
       count(*) AS reuses,
       percentile_disc(0.5) WITHIN GROUP (ORDER BY age) AS p50_age,
       percentile_disc(0.9) WITHIN GROUP (ORDER BY age) AS p90_age,
       percentile_disc(0.99) WITHIN GROUP (ORDER BY age) AS p99_age,
       max(age) AS max_age,
       percentile_disc(0.5) WITHIN GROUP (ORDER BY rotations_missed) AS p50_rotations_missed,
       max(rotations_missed) AS max_rotations_missed
FROM reuse
JOIN exomem_oauth_clients AS client ON client.id = reuse.client_id
GROUP BY 1
ORDER BY reuses DESC;
ROLLBACK;
```

### Revoke connected apps

Revoke the narrowest scope that stops the problem. Each step takes effect on the
next token request or MCP call. An access token fails at once, because every call
checks the family and grant, and a refresh token fails at its next use.

1. To disconnect one app, ask its owner to open Home, go to "Connected apps",
   and press "Disconnect" beside the app, then confirm. This revokes the app's
   grant and every token family under it, with the reason `owner_disconnected`.
   Other apps stay connected.
2. To revoke one family as an operator, find its ID and send the request below.
   The family ends; the grant stays, so the app can authorize again.
   ```bash
   curl -sS -X POST "$EXOMEM_PUBLIC_BASE_URL/api/exomem/admin/oauth-revocations" \
     -H "Authorization: Bearer $EXOMEM_ADMIN_TOKEN" -H "Content-Type: application/json" \
     -d '{"action":"family","ownerUserId":"<user-uuid>","tenantId":"<tenant-uuid>","familyId":"<family-uuid>"}'
   ```
   The response is `{"success":true,"revoked":true,...}`. To find the family,
   list the account's live families with the read-only query below.
   ```sql
   SELECT family.id, client.client_id, family.created_at, family.expires_at
   FROM exomem_oauth_token_families AS family
   JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = family.grant_id
   JOIN exomem_oauth_clients AS client ON client.id = family.client_id
   WHERE oauth_grant.user_id = '<user-uuid>' AND oauth_grant.tenant_id = '<tenant-uuid>'
     AND family.revoked_at IS NULL AND family.expires_at > now();
   ```
3. To revoke every family on an account, send the same request with
   `"action":"account"` and no `familyId`. This revokes every grant, family and
   unused authorization code of the account, and it also blocks the account from
   authorizing again. No route lifts that block, so use it only when every app
   of that account must lose access for good. The response gives
   `revokedFamilies`.
4. An app can revoke its own token through `/api/evermatter/oauth/revoke` (RFC 7009),
   with the form fields `token` and `client_id`. Substrate answers `200` for a
   well-formed request, whether or not the token existed.

A revoked app never regains access with an old token. The person connects the
app again from the app's own connect step, which creates a new grant and family.

### Withdraw or revive a self-registering client

A client is admitted when it is enabled and either pinned, admitted through the
generic lane, or serving a valid metadata document from a host in
`exomem_oauth_admitted_cimd_hosts` (`chatgpt.com` → `openai`, `claude.ai` →
`claude`). Clients on an admitted host register and refresh themselves on
contact with `/authorize`. While the generic lane is enabled a CIMD client from
any other https host registers the same way, with no platform and a slot in the
generic partition; see "Generic MCP clients" below.

To withdraw one, delete its allowlist row. Setting `enabled = false` on the
client is not a durable off switch, because the next anonymous contact
re-enables it. Deleting the row for `claude.ai` withdraws every Claude client,
because claude.ai serves one global client document.

While the generic lane is enabled a deleted host no longer withdraws its
clients by itself: the lane admits them like any other unlisted host. There is
no one-action way to withdraw a single unlisted host while the lane stays
open -- deleting the allowlist row only removes the platform binding, and
disabling the client's row is undone by its next `/authorize` contact, which
re-registers and re-enables it. The one broad withdrawal is closing the lane
(`exomem_oauth_generic_client_lane`), which cuts every generic and unlisted
CIMD client at once. No per-host block list exists. Propose one as its own
OpenSpec change when a single host needs blocking while the lane stays open.

Cached metadata lives 24 hours. When it lapses, the sweep disables the row, and
token issuance, refresh and MCP calls need unexpired metadata. A self-registered
connector's next refresh fetches the document again, through the same allowlist
and checks as `/authorize`, revives the row and then rotates the token. Its MCP
calls fail with `401` only until that refresh. If the fetch or a check fails,
`/token` answers `503` with `server_error` and leaves the refresh token unspent,
so the client keeps its tokens and tries again later. A refresh token that is
not live still gets `invalid_grant`. A lapse is not a revocation and burns no
refresh token. An operator-registered client is not fetched again at refresh.

The rate-limit rule `oauthConnectorMetadataRefetchFailureClient` counts the
failed re-fetches of each client ID. A successful re-fetch counts nothing. Past
the limit, a refresh that needs the document gets the same `503` without a
fetch until the window ends. Each such refresh logs
`exomem_oauth_connector_metadata_refetch` with an `outcome` of `refreshed`,
`failed` or `rate_limited`. Each `503` also logs the token rejection stage
`refresh_metadata_unavailable` with the client ID.

Withdrawing a host leaves one known residual. `/token` cannot tell a withdrawn
host from a failed fetch. Once a withdrawn host's connector has lapsed metadata,
its live refresh tokens get `503` with `server_error`, not `invalid_grant`. Its
client keeps those tokens and retries until they expire or you revoke their
family. Its MCP calls answer `401` throughout.

Operator registration and enabling of a pinned client still check the legacy
Hosted staged-release and artifact rows. A follow-up change must replace that
authority before a new pinned client can be registered.

### The first-party Home client

Migration 0066 seeds one client with the admission mode `first_party`. On each
call to an owner's cell, Home's server mints a 120-second token for this
client. The authorization, code exchange and refresh paths of this release
and the one before exclude it: they admit a pinned or generic mode or admitted
CIMD metadata, and no supported writer gives this client metadata. Only the
gateway's token lookup admits the mode. The app list and the client slots
leave the client out.

Deploy the gateway that admits the mode before you set
`EXOMEM_CLOUD_HOME_CHANNEL_ENABLED`. An older gateway refuses every Home token
with `401`, and Home then shows the cell as unreachable. Home's server calls
for every owner from a few shared network addresses, and the gateway keeps no
per-network-address limit, so a first-party token is bounded only by the
per-tenant limit.

Migration 0066 stops if an ordinary client already holds the id
`exomem-cloud-home`. Rename or delete that client, then run the migration again.

The operator page can disable the Home client. The gateway then refuses the
tokens that Home minted, and Home shows levels and activity as unavailable
(`HOME_CLIENT_DISABLED`). The page cannot enable the client again, because the
enable path needs a client artifact that this client does not have. To enable
it again:

1. Run this statement against the production database:

   ```sql
   UPDATE exomem_oauth_clients SET enabled = true, updated_at = now()
   WHERE admission_mode = 'first_party';
   ```

2. Open Home for an account with a running cell.

The levels and recent activity show again.

### Limits that one assistant's users share

An assistant's servers call from a few network addresses for all of its users,
and one client ID serves all of them. No limit refuses a call whose credential is
valid, except the coarse ceilings per network address of the token and revocation
endpoints, and a missing
or wrong credential always gets its own answer: the gateway's `401`, and the token
endpoint's `400` or `401`. Every value lives in
`src/lib/exomem-hosted/rate-limit.ts` with its arithmetic for the load target of
10,000 tenants.

| Rule                            | Counts                                             | Limit                              |
| ------------------------------- | -------------------------------------------------- | ---------------------------------- |
| `oauthAuthorizeIp`              | `/authorize` starts per IPv4 address or IPv6 /64   | 60 in 10 minutes                   |
| `oauthAuthorizeIpv6Prefix`      | `/authorize` starts per /48 after the /64 check    | 500 in 10 minutes                  |
| `oauthClientRegisterIp`         | every dynamic registration of one network address  | 500 in 10 minutes                  |
| `oauthClientRegisterIpv6Prefix` | every dynamic registration of one IPv6 /48         | 5,000 in 10 minutes                |
| `oauthTokenIp`                  | every token request, before the form is read       | 6,000 a minute per network address |
| `oauthTokenFamily`              | live refresh tokens presented for one token family | 200 in 10 minutes                  |
| `oauthRevokeIp`                 | every revocation request, before the body is read  | 6,000 a minute per network address |
| `mcpIdentity` (gateway)         | every call of one tenant and client                | 300 a minute                       |
| `signInCodeFailureAccount`      | wrong codes for one owner's account                | 20 a day                           |
| `signInCodeFailureEmail`        | wrong codes for one new person's email address     | 20 a day                           |
| `signInCodeFailureNetwork`      | wrong sign-in codes from one network address       | 50 an hour                         |

An office behind one IPv4 address or IPv6 /64 shares the first limit. Networks
in one IPv6 /48 also share the second limit. Retries count. If the route refuses
a start, the person can try again after the window ends.

No authorize or token limit keys on a client ID: it is public, so such a limit
would let anyone lock every user of an assistant out. One limit does key on a
client ID, `oauthConnectorMetadataRefetchFailureClient`, 10 in 10 minutes. It
counts failed fetches of a connector's lapsed metadata document, never a call
(see "Withdraw or revive a self-registering client"). Registration's
`oauthClientRegisterIp` and `oauthClientRegisterIpv6Prefix` are
per-network limits on writes (see "Generic MCP clients"). A token family is one
code exchange's chain of refresh tokens, so one client ID on several devices has
one family per device on its one grant.

The authorize event (`oauth.authorize.refused` or `oauth.authorize.admitted`) names
the reason, the client kind, and for an operator or CIMD client its platform or
metadata host. A CIMD client that the generic lane admitted names a host that its
registrant chose. A token answer of `429` means the network address passed the
coarse `oauthTokenIp` ceiling: look for a client that loops. A refused credential
is never answered `429` in place of its `400` or `401`. The gateway keeps no
per-address bucket: a call with no bearer costs no query, and a wrong bearer costs
one indexed read. The gateway image reads its other limits from the same file, so a
change to `mcpIdentity` needs an image build and a Helm roll.

### Generic MCP clients

A generic client is an MCP client that no marketplace distributes, such as
Codex CLI or a hand-written agent. It registers itself through RFC 7591 dynamic
client registration at `/api/exomem/oauth/register`. It has no platform and no
metadata host. The lane ships disabled.

What the lane widens: any program can register and ask for authorization, and
an OAuth client ID metadata document from any https host is admitted on first
contact with `/authorize`, not only the allowlisted hosts. The invite stays the
only way to a tenant. A generic client reaches an account only when the person
who signs in already owns one, or holds an unspent invite. PKCE S256, exact
redirect matching, single-use codes and resource binding apply as for every
other client.

Attribution is lost once the lane is enabled. Admission state cannot tell which
software wrote a memory. A generic client may name itself in `client_name`, and
nothing verifies that name: a generic client can call itself "Claude". The
consent page and Home must show the name as the client's own claim. A client
that declares no readable name has none stored.

Registration has these bounds:

- 500 registrations in 10 minutes per IPv4 address, or per IPv6 /64: 3,000 an
  hour and 72,000 a day, seven times the load target's 10,000 tenants arriving
  in one day. A web assistant may register from its own servers for each user,
  so one network address may be shared by all of them. An IPv6 address is also
  limited by its /48, 5,000 in 10 minutes, taken after the /64's: a /48 holds
  65,536 /64 keys, so under the /64 key alone one holder could register 32.8
  million in 10 minutes. The /48 key cuts that about 6,500-fold, to 500 a
  minute (30,000 an hour). The key always applies. Unrelated customers can
  share a /48, so a neighbour that spends its budget delays that /48's
  registrations for up to the 10-minute window; the cost stays inside the /48.
  The sweep keeps free slots in the partition (below); the bound is the
  backstop.
- The generic partition's bound of unretired clients, 500,000 at launch,
  counted apart from operator and allowlisted-CIMD clients. Lane-admitted CIMD
  clients -- auto-registered rows with no platform -- count in the generic
  partition, so a CIMD flood draws on the same bound as DCR. The sweep frees
  the slot of a client that has held nothing for its grace; see "Client slots
  and retirement". Read it with `SELECT * FROM exomem_oauth_client_partitions();`.
- Registration never makes room, and takes no cohort lock. The once-a-minute
  sweep keeps 15,000 slots free in the generic partition: while fewer are free,
  it retires up to 15,000 of the oldest clients of the whole partition (dynamic
  registrations and lane-admitted CIMD clients) that no grant ever named and that
  hold nothing live (no grant that is not revoked, no authorization in progress,
  no unexpired code or token). It spares a client that was touched within the
  last hour, so a person part-way through connecting keeps the slot. A flood
  therefore replaces only rows that never carried a person's access. Migration
  0109 keeps the choice cheap: the column `exomem_oauth_clients.first_granted_at`
  is set by a trigger when a grant first names a client, and a partial index
  lists the unused clients of the partition in age order. The sweep chooses the
  clients before it takes the cohort lock, reading that index to the floor in
  batches until it has the slots the partition lacks, and checks each batch
  against `exomem_oauth_clients_holding_live_authority` in one read. It checks
  the chosen clients again under the lock, with one read of the view for all of
  them, because only the grants table has a `client_id` index and a probe per
  client would scan the live tokens, families, codes and transactions once for
  each. The hold covers the recheck and the update of at most 15,000 clients
  and the counter trigger; its duration was checked locally on generated data
  at the partition bound, with live tokens beside the unused clients. A sweep that retired clients holds the partition counter's generic row
  until it commits, so a registration waits at the counter for that long; a sweep
  that retired none stalls no registration. A retired client's ID
  meets the unknown-app page at `/authorize`, which tells the person to remove
  the connection from the app and add it again; a lane-admitted CIMD client
  registers again by itself at its next authorization.
- One IPv4 address or IPv6 /64 registers at most 50 a minute, and one IPv6 /48
  at most 500 a minute however many /64s it uses, so one /48 holder can neither
  fill the partition nor outrun the sweep. The sweep restores up to 15,000 free
  slots each minute, and people share what a flood leaves before the next sweep:
  a flood of 14,500 a minute leaves about 500. A holder of many /48s can fill it: about 17
  /48 networks at their 30,000 an hour (or about 167 IPv4 addresses at their
  3,000) fill an empty partition inside the first hour, and more than 30 /48
  networks (or more than 300 IPv4 addresses) register more than the 15,000 a
  minute that the sweep frees. A flood that registers more than 15,000 a minute,
  or more than the partition's free slots inside its first hour, outruns the
  sweep. Every registration then gets `429` until the flood stops or its clients
  pass the hour, and no client in use is retired. The `retiredUnusedGeneric` count in the reconcile response shows
  the sweep's work, and the headroom read below shows the fill.
- Redirects: https, loopback http, or a private-use URI scheme such as
  `cursor://anysphere.cursor-mcp/oauth/callback`, without credentials or a
  fragment. The URL must be hierarchical (`scheme:/`), and its scheme must be
  longer than one letter and none of http, https, ws, wss, ftp, ftps, file, blob,
  data, javascript, vbscript, about, view-source or filesystem
  (`src/lib/exomem/oauth-redirect.ts` holds the closed list). A registration that mixes an admissible redirect with one it
  cannot use registers the admissible ones, and the `201` answer lists them. It
  is refused only when none is admissible. Another app on the same computer can
  claim a private-use scheme; PKCE S256 and the exact redirect match bound that.
  A request that fails before consent for such a client ends on the page
  `/exomem/authorize/cannot-start`, never on the scheme, because the redirect
  would launch the program that owns it. The consent page and the Home app list
  name a client with no name by its scheme and mark it as the app's own claim.
- A registration that a network limit refused (the address's, or for IPv6 the
  /64's or /48's) answers `429` with a
  `Retry-After` of the seconds left in that limit's window and an empty body, while
  the lane is enabled. One that a full generic partition refused answers `429`
  with a `Retry-After` of 60, the sweep's interval. The metadata document
  advertises the endpoint then; the second answer does disclose that the partition
  is full. Every other refusal answers `404` with an empty body, whatever the
  cause, and so does either one while the lane is disabled. The log event
  `exomem_oauth_register_rejection` names the stage (`rate_limit`,
  `partition_full`, `request`, `registration`), never a request value.

Deploy order: the web deploy applies the migration and the grants script; both
predate the image that needs them. Migration 0062 adds the lane and its arm;
0088 adds the one admission function, `exomem_oauth_client_admitted`, and the
stored `client_context`. The gateway reads the function on every token lookup,
for every client, so roll a gateway image that calls it only after that web
deploy, or every MCP call fails. Migration 0116 adds `exomem_sign_in_resets`,
which the gateway's token lookup probes on every MCP request whether the reset
switch is on — the same rule holds for it. Migration 0121 adds
`exomem_tenant_lock_waits`, which the same lookup probes for the tenant lock's
reply notice, so the same rule holds for it too. That notice reaches assistants
only when the gateway also runs with `EXOMEM_TENANT_LOCK` on. The function
exists first, so an older gateway's inlined rule keeps working against the new
schema during the window.

Tenant lock rollback: unsetting `EXOMEM_TENANT_LOCK` is the kill switch, and it
also drops the lock's gates. A locked cell's export and deletion then run
without a proof. A locked owner's sign-in factor changes then need no proof,
and the owner's code-key changes are no longer refused. The sign-in reset is
refused for every owner while the switch is off. Once any tenant has locked a
cell, do not unset the switch. This query names the locked live cells:
`SELECT cell_id FROM exomem_tenant_lock_keys WHERE first_tenant_locked_statement_at IS NOT NULL AND cell_id = exomem_cloud_active_cell_id(tenant_id)`.
No narrower rollback exists yet: no switch turns off new lock enrolment alone
while locked cells keep their gate. That switch is open debt.

Enable the lane only when all of these are true:

- The deployed release retires idle generic clients
  (`reclaim-oauth-client-slots`, migration 0067), and the reconcile job's
  response includes `oauth.retiredGeneric`. Without slot reclaim, the
  partition fills once and stays full.
- Done in migration 0088 (`admit-standard-mcp-clients`): each OAuth client
  carries a stored `client_context`, coding or conversation, set at
  registration from its redirect shape and readable by the gateway and the
  apps list. The owner changes it on Home. That is right for every client
  admitted at launch, and no longer puts a desktop chat app with a loopback
  callback into coding permanently.
- An independent review has checked that the consent page names the client
  and its scopes plainly, shows the client's name as its own claim, and names
  the verified host that served its document for a CIMD client.
- One real third-party MCP client, such as Codex CLI, has completed
  registration, authorization, tool discovery and a durable capture in a test
  environment with the lane enabled.

To enable the lane:

1. Run this statement against the production database:
   ```sql
   UPDATE exomem_oauth_generic_client_lane SET enabled = true, updated_at = now();
   ```
2. Request `/.well-known/oauth-authorization-server/api/exomem/oauth`.

The document now includes `registration_endpoint`.

To withdraw the lane in one action:

1. Run this statement against the production database:
   ```sql
   UPDATE exomem_oauth_generic_client_lane SET enabled = false, updated_at = now();
   ```
2. Request the metadata document again.
3. If the lane stays off, deploy the web app again. The landing page is static,
   and its connect step tells visitors that any MCP client can connect.

The document has no `registration_endpoint`, and the registration endpoint
answers `404`. Every generic client stops at every stage at once: authorization,
consent, token exchange, refresh and MCP calls through the gateway. A CIMD
client whose host is not allowlisted stops the same way -- its lane was the
generic lane -- while allowlisted CIMD clients and operator clients are not
affected.

Withdrawal suspends live grants; it does not revoke them. Grant and token rows
stay, and enabling the lane again lets unexpired tokens and refresh families work
again. To end them for good, revoke every generic token family:

```sql
UPDATE exomem_oauth_token_families AS family
SET revoked_at = COALESCE(family.revoked_at, now()),
    revoked_reason = COALESCE(family.revoked_reason, 'operator_revoked')
FROM exomem_oauth_clients AS client
WHERE family.client_id = client.id AND client.admission_mode = 'generic';
```

To stop one generic client, set `enabled = false` on its row. Registration never
rewrites an existing row, so that client ID stays stopped. The app can still
register again under a new client ID while the lane is enabled. Once the stopped
client holds nothing for `EXOMEM_OAUTH_IDLE_CLIENT_GRACE_HOURS`, the sweep
retires it. A client that no grant ever named also retires early, once it has been
untouched for an hour, while the partition is short of free slots. Then `/token`
answers `invalid_client` for a client that held a grant, and `/authorize` shows
the unknown-app page for one that did not. SDK-based apps register again by
themselves. To keep one person's apps out, revoke that person's access
instead.

### Client slots and retirement

Each client takes one slot in one of three partitions: operator, auto-registered
CIMD connectors, and generic clients. Each partition's bound is a row in
`exomem_oauth_client_partition_bounds`, beside `used`, its count of unretired
clients. Database triggers keep `used` current on every write to the clients
table, so admission reads one row at any population. The function
`exomem_oauth_client_partitions()` returns each partition's `bound` and `used`.
The first-party Home client takes no slot. An
auto-registered CIMD client with no platform is one only the generic lane can
admit, so it counts in `generic`, not `auto_registered`.

| Partition         | Launch bound | What one slot is                                                        |
| ----------------- | ------------ | ----------------------------------------------------------------------- |
| `operator`        | 96           | A client that an operator registered by hand.                           |
| `auto_registered` | 50,000       | A connector on an allowlisted host, or the one global claude.ai client. |
| `generic`         | 500,000      | A dynamically registered app, or a lane-admitted CIMD client.           |

A bound limits two things: the clients connected at the same time, and the rows
that a registration flood can add before the sweep retires them. Each
self-registering bound was 50 clients for each of 1,000 accounts, because a heavy
user runs 15 to 25 apps or more at peak. The load target is 10,000 tenants
(`openspec/project.md`). Migration 0107 raised the generic bound to 500,000, 50
clients for each of those tenants. The auto-registered bound stays at 50,000,
which is five connectors for each tenant at the load target: raise it with the
statement below when the headroom read shows it more than half used. Migration
0093 made the partition check cost the same at any population.

To change a bound:

1. Run this statement with the partition and the new bound:
   ```sql
   UPDATE exomem_oauth_client_partition_bounds
   SET bound = <new-bound>, updated_at = now()
   WHERE client_partition = '<partition>';
   ```
2. Read the headroom, as described below.

The new bound applies to the next admission. A bound below `used` admits no new
client until enough clients retire. Never delete a row: a partition without a
row refuses every new client, and the headroom read fails.

A retired client keeps its row but takes no slot. Retirement never deletes a
row, so bootstrap provenance stays readable. The database refuses to enable a
retired client and refuses to retire the Home client. The operator enable
action refuses a retired client too. A retired operator client stays retired:
an operator registration of the same client ID leaves it retired and disabled,
so register a new client ID instead. A retired auto-registered connector
revives itself, as described below.

The reconcile job, `/api/cron/exomem-reconcile`, runs the sweep every minute.
Each run does these things:

- It deletes expired authorization transactions, codes and tokens, at most 500
  of each.
- It disables CIMD clients whose metadata expired.
- It retires a disabled auto-registered connector that held a grant once its
  metadata expired more than `EXOMEM_OAUTH_LAPSED_CONNECTOR_GRACE_HOURS` ago.
- It retires a disabled auto-registered connector that never held a grant once
  its last registration is older than `EXOMEM_OAUTH_IDLE_CLIENT_GRACE_HOURS`.
  A flood of connector registrations therefore clears in about a day.
- It disables and retires a generic client that has held nothing for
  `EXOMEM_OAUTH_IDLE_CLIENT_GRACE_HOURS`: the client registered before the
  grace began, and no grant of it was created, renewed or revoked since.
- It retires at most 1,000 clients per partition, 60,000 an hour. One network
  address registers at most 3,000 an hour.
- While fewer than 15,000 slots are free in the generic partition, it retires the
  oldest never-granted clients, up to 15,000, as "Generic MCP clients" says. This
  step runs after the idle retirements, in the same transaction.
- Once an hour per partition, it recounts the partition's unretired clients
  exactly and corrects `used`. The response's `partitionRecounts` gives the
  correction for each partition that was due. A non-zero correction logs
  `exomem-oauth: client partition <partition> counter corrected by <n>`, and
  means a write bypassed the counting triggers.

The sweep never retires a client in the view
`exomem_oauth_clients_holding_live_authority`: a client that holds a grant that
is not revoked, an unexpired code, access token or refresh token, or an
authorization in progress. A connected app therefore keeps its slot until its
person disconnects it in Home.

A retired connector revives its own row at its next authorization, if its
partition has a free slot. A full partition refuses it like a new connector.

A retired generic client's ID stops working, and nothing revives it. `/token`
answers `401 invalid_client` for an unknown or retired client ID. Clients built
on the MCP TypeScript SDK (checked against version 1.27) then register again by
themselves. A client that never finished an authorization goes to `/authorize`
instead, which answers `400 invalid_request` without a redirect, as RFC 6749
requires for an unknown client. Its person must remove the app's saved sign-in,
for example by removing and adding the server again, and then connect again.

To read the headroom, request `GET /api/exomem/admin/oauth-clients` with the
operator bearer. The `headroom` object gives `bound`, `used` and `free` for each
partition. The SQL equivalent is `SELECT * FROM exomem_oauth_client_partitions();`.

A recount reads every unretired client, about 70–90 ms with 500,000 in each
self-registering partition, while a registration in that partition waits. A
bounds row that you add has no count until a recount: its partition admits no
new client and the headroom read fails until then. To recount at once, for example after a
restore with triggers disabled or after adding a bounds row by hand, run:

```sql
SELECT client_partition, exomem_oauth_client_partition_recount(client_partition) AS corrected
FROM exomem_oauth_client_partition_bounds;
```

A `NULL` correction means a registration held that partition; run it again.
The sweep reports such a partition as `null` in `partitionRecounts` and
recounts it on its next run.

If the sweep fails, the reconcile job answers `503` and logs
`exomem-oauth: expired state and client retirement lane failed`. A malformed
grace setting fails every run until you correct it.

Migration 0067 changes `exomem_oauth_clients` first, then builds five indexes:
two on grants, two on refresh tokens and one on access tokens. It holds its lock
on clients until it commits, so every read of clients waits for the builds.
Bearer validation reads clients, so every MCP call waits too. Each build also
blocks writes to its own table, such as token issuance and refresh. Before you
deploy the release that contains slot reclaim:

1. Run this read-only query against the production database:
   ```sql
   SELECT relname, reltuples::bigint AS estimated_rows
   FROM pg_class
   WHERE relname IN ('exomem_oauth_grants', 'exomem_oauth_refresh_tokens',
                     'exomem_oauth_access_tokens');
   ```
2. Estimate the wait as about 0.2 to 0.5 seconds per million rows for each
   build.
3. If every table holds fewer than one million rows, deploy as usual.
4. Otherwise, deploy in the quietest hour, and expect MCP calls and token
   requests to wait for the builds.

On a synthetic table of one million rows on local Postgres 16, one build took
0.2 to 0.4 seconds. If a table lock is not free within five seconds, the
migration fails and rolls back, and you can deploy again.

To roll back a release that contains slot reclaim, roll forward if you can. The
earlier code cannot revive a retired connector, because its registration sets
`enabled = true` without clearing `retired_at`, which the database refuses. If
you must roll the code back:

1. Deploy the earlier release.
2. Run this statement against the production database:
   ```sql
   UPDATE exomem_oauth_clients
   SET retired_at = NULL, updated_at = now()
   WHERE auto_registered AND retired_at IS NOT NULL;
   ```

Deploy first: until the earlier release replaces it, this release's sweep can
retire connectors again. Retired connectors then revive on their next
authorization, as before the release. The migration stays applied.

#### Retire spent reviewer bootstrap clients

Nothing creates, consumes or revokes a reviewer bootstrap authority since Hosted
was retired, so the sweep never retires these clients. Each one is disabled and
can never be enabled again, but it still takes an operator slot.

1. Run this read-only query against the production database, and keep its output:
   ```sql
   SELECT client.id, client.created_at,
          ARRAY(
            SELECT DISTINCT authority.state
            FROM exomem_marketplace_reviewer_oauth_bootstrap_authorities AS authority
            WHERE authority.oauth_client_id = client.id
          ) AS authority_states,
          exomem_oauth_client_holds_live_authority(client.id) AS holds_live_authority
   FROM exomem_oauth_clients AS client
   WHERE client.reviewer_bootstrap_ever_authorized
     AND client.retired_at IS NULL
     AND NOT client.enabled
     AND NOT EXISTS (
       SELECT 1 FROM exomem_marketplace_reviewer_oauth_bootstrap_authorities AS authority
       WHERE authority.oauth_client_id = client.id AND authority.state = 'active'
     )
   ORDER BY client.created_at;
   ```
2. Get the operator's approval for the listed IDs. A row with
   `holds_live_authority = true` stays, and step 3 skips it.

The next step changes live operator capacity. Run it only with the approved IDs.

3. Run this statement with the approved IDs:
   ```sql
   UPDATE exomem_oauth_clients AS client
   SET retired_at = now(), updated_at = now()
   WHERE client.id = ANY('{<approved-id>,<approved-id>}'::uuid[])
     AND client.reviewer_bootstrap_ever_authorized
     AND client.retired_at IS NULL
     AND NOT client.enabled
     AND NOT exomem_oauth_client_holds_live_authority(client.id)
   RETURNING client.id;
   ```
4. Run `SELECT * FROM exomem_oauth_client_partitions();`.

The `operator` row shows `used` lower by the number of rows that step 3
returned. Whether the operator bound of 96 can return to 32 is a separate
decision; take it from this number.

### OpenAI domain proof

OpenAI issues the value for `OPENAI_APPS_CHALLENGE` and fetches it from the host of the
app's URL. The web app serves the canonical origin; the Cloud gateway serves the Cloud MCP
host.

1. For the canonical origin, store the exact single-line value in each web deployment.
2. For the Cloud MCP host, set `cloudGateway.openaiAppsChallenge` in the private platform values.
3. Redeploy the web app, or upgrade the platform release for the gateway.
4. Request `/.well-known/openai-apps-challenge` on that host.

The route returns only the plain-text value with `Cache-Control: no-store`. An
absent or unsafe value returns `404`. Never put the value in a shell command,
ticket, screenshot, test fixture or log. To rotate it, replace the value and
redeploy before the provider verifies it. To remove it, delete the variable,
redeploy, and confirm that the route returns `404`.

## Identity lock and issuance log

Migrations `0131` and `0132` lock the rows that decide which tenant a credential reaches. They also record each
credential that the web app issues. Migration `0133` records each change of a cell's image. This section says what the lock refuses and which statement the schema owner runs in an emergency.
It also says how to read the log and how download tickets use the database. The design is the OpenSpec change
`lock-cloud-identity-rows-and-record-issuance`. Its section "What the claim does not cover" lists the limits of the
claim, and those limits belong beside every statement of it.

Six database roles appear here. `substrate_owner` owns the schema and runs the migrations. `substrate_app` is the web
app's role. `exomem_gateway` and `exomem_cellctl` are the gateway's and the controller's roles. `substrate_audit` reads
the log, the record of image changes and the columns that the checks below compare. `substrate_observer` reads states,
images and error codes for the daily checks.

### The read-only role for daily checks

`substrate_observer` can read and can write nothing. Use it for every daily check instead of a role that can write. It
reads:

- the state, image, error code, hold, size, last backup and custody observation of each cell;
- the settings, the rollout, the node capacity, the image history and the record of image changes;
- the applied migrations, the schema releases, the alert transitions and the health proofs;
- the state, attempts, times and error codes of queued e-mail, exports and imports.

It reads no person, tenant, e-mail address, link, key, grant or digest. `SELECT *` on most of these tables is refused, so
name the columns. The list is the last block of `scripts/exomem-cloud-grants.sql`.

Create the role once, in `psql`, as the schema owner or another role that may create roles. `\password` asks for the
password and sends only its hash. Store the password where the checks read their credentials.

```sql
CREATE ROLE substrate_observer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE substrate_observer SET default_transaction_read_only = on;
ALTER ROLE substrate_observer SET statement_timeout = '30s';
\password substrate_observer
```

The next run of the migration job gives the role its columns. To give them now, run the `migrate-database` workflow for
`main` with `dry_run` set to false. The role needs no membership in another role. It needs the connect right on the
database and the usage right on the schema, which `PUBLIC` holds unless somebody revoked them.

To take the access away, run `ALTER ROLE substrate_observer NOLOGIN;`. A right that somebody adds by hand in this schema
lasts until the next run of the grants step.

### What the lock refuses

The grants script and the guards work together. The grants script takes rights from `substrate_app` on every run. A guard is a trigger that refuses a statement unless the schema owner runs it.
It still holds when a grants script gives too much. A guard raises `EXOMEM_ROW_LOCKED: <operation> on <table> is refused` with SQLSTATE `42501`. An error
that reads `permission denied` comes from the grants script, not from a guard.

| Table                                     | Refused to the web app's role                                                                                                                                 | Update guard                                     | Delete and truncate guards                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------- |
| `exomem_oauth_grants`                     | A change to any column except `scopes`, `refresh_allowed`, `authorization_transaction_id`, `updated_at`, `revoked_at` and `client_context_override`; a delete | `exomem_oauth_grants_identity_lock`              | `exomem_oauth_grants_delete_lock`, `exomem_oauth_grants_truncate_lock`     |
| `exomem_oauth_token_families`             | A change to any column except `revoked_at` and `revoked_reason`                                                                                               | `exomem_oauth_token_families_identity_lock`      | none: deletes stay                                                         |
| `exomem_oauth_access_tokens`              | A change to any column except `revoked_at`                                                                                                                    | `exomem_oauth_access_tokens_identity_lock`       | none: deletes stay                                                         |
| `exomem_oauth_refresh_tokens`             | A change to any column except `consumed_at`                                                                                                                   | `exomem_oauth_refresh_tokens_identity_lock`      | none: deletes stay                                                         |
| `exomem_cloud_service_credentials`        | A change to any column except `revoked_at` and `revoked_by_principal_digest`; a delete                                                                        | `exomem_cloud_service_credentials_identity_lock` | `exomem_cloud_service_credentials_delete_lock`, `..._truncate_lock`        |
| `exomem_sessions` | A change to any column except `last_seen_at`, `revoked_at`, `auth_methods`, `factor_checked_at`, `factor_check_misses` and `sign_in_check_used_at` | `exomem_sessions_identity_lock` | none: deletes stay |
| `exomem_oauth_clients`                    | A change to `id` or `client_id`; a delete                                                                                                                     | `exomem_oauth_clients_identity_lock`             | `exomem_oauth_clients_delete_lock`, `exomem_oauth_clients_truncate_lock`   |
| `exomem_tenants`                          | A change to `owner_user_id`; a delete                                                                                                                         | `exomem_tenants_identity_lock`                   | `exomem_tenants_delete_lock`, `exomem_tenants_truncate_lock`               |
| `exomem_cloud_cells`                      | A change to `cell_id` or `tenant_id`; a delete                                                                                                                | `exomem_cloud_cells_identity_lock`               | `exomem_cloud_cells_delete_lock`, `exomem_cloud_cells_truncate_lock`       |
| `exomem_users`                            | A delete                                                                                                                                                      | none                                             | `exomem_users_delete_lock`, `exomem_users_truncate_lock`                   |
| `exomem_marketplace_reviewer_credentials` | A delete                                                                                                                                                      | none                                             | `exomem_marketplace_reviewer_credentials_delete_lock`, `..._truncate_lock` |

Four more rules hold on the same terms:

- A revocation or consumption time that is already set cannot change. A statement that keeps the value succeeds.
- `schema_releases`, `exomem_cloud_issuance_log` and `exomem_cloud_image_changes` refuse every insert, update, delete and truncate.
  Only the schema owner and the routines that run as the schema owner may write them. The guards are `schema_releases_owner_only`,
  `exomem_cloud_issuance_log_owner_only`, `exomem_cloud_image_changes_owner_only` and the matching `..._owner_only_truncate` triggers.
- A row in `exomem_cloud_download_tickets` cannot change. The guard is `exomem_cloud_download_tickets_update_lock`.
- A truncate that cascades from another table meets the same guards.

The schema owner is exempt, because it can drop any guard. The lock is stated against the select, insert, update,
delete and truncate rights. It does not hold against a role that holds the trigger right, or a create right on the
database or on a schema. The checks below read those rights.

### Emergency statements

Run each statement as the schema owner, in `psql`, and write down its time and text. Read the error first, to see which
statement fits.

- `permission denied for table` or `for column`: the grants script withheld a right. Use statement 1.
- `EXOMEM_ROW_LOCKED`: a guard refused a flow. Use statement 2.
- A credential insert fails, and the error names `exomem_record_issuance` or the log: the recording failed. Use
  statement 3.
- A release or a cell update fails, and the error names `exomem_record_image_change` or `exomem_cloud_image_changes`: the
  recording of an image change failed. Use statement 4.

| No  | Statement                                                      | What it suspends                                                                                                                                                                                                                     | Undo                                                          |
| --- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| 1   | `GRANT UPDATE (<column>) ON <table> TO substrate_app;`         | Only the missing right on that column. The guard still refuses a fixed column. The grant lasts until the next run of the grants script, which is the next merge.                                                                     | `REVOKE UPDATE (<column>) ON <table> FROM substrate_app;`     |
| 2   | `ALTER TABLE <table> DISABLE TRIGGER <guard>;`                 | That guard, for every role, on that table. The table's protection then rests on rights alone, and the grants script does not re-enable the trigger. A migration does not either.                                                     | `ALTER TABLE <table> ENABLE TRIGGER <guard>;`                 |
| 3   | `ALTER TABLE <table> DISABLE TRIGGER <table>_issuance_record;` | The claim that the database records each credential, for that credential kind. A credential that the web app creates while the trigger is off has no record. The check "credential rows without a record" lists each one afterwards. | `ALTER TABLE <table> ENABLE TRIGGER <table>_issuance_record;` |
| 4   | `ALTER TABLE <table> DISABLE TRIGGER <image trigger>;` | The record of that image's changes. A change that is made while the trigger is off has no line, and no check lists it afterwards. Write down the image before and after by hand. | `ALTER TABLE <table> ENABLE TRIGGER <image trigger>;` |

For statement 4, `<table>` and `<image trigger>` are one line of this list:

- `exomem_cloud_cells`: `exomem_cloud_cells_desired_image_insert_record`, `exomem_cloud_cells_desired_image_update_record`,
  `exomem_cloud_cells_observed_image_insert_record`, `exomem_cloud_cells_observed_image_update_record`
- `exomem_cloud_settings`: `exomem_cloud_settings_release_image_record`
- `exomem_cloud_rollout`: `exomem_cloud_rollout_last_good_image_record`

The recording triggers of statement 3 are `exomem_oauth_token_families_issuance_record`, `exomem_oauth_access_tokens_issuance_record`,
`exomem_oauth_refresh_tokens_issuance_record`, `exomem_cloud_service_credentials_issuance_record`,
`exomem_cloud_download_tickets_issuance_record` and `exomem_sessions_issuance_record`. Each one sits on the table that its name gives.

Four more triggers end a record when its credential is revoked or its row is deleted: `exomem_cloud_service_credentials_issuance_end_revoke`
and `exomem_cloud_service_credentials_issuance_end_delete` on `exomem_cloud_service_credentials`, and
`exomem_oauth_token_families_issuance_end_revoke` and `exomem_oauth_token_families_issuance_end_delete` on
`exomem_oauth_token_families`. While they are off, a service credential's record stays open and the prune never deletes it.
A token family's record then keeps its expiry.

Two triggers on `exomem_cloud_cells`, `exomem_cloud_cells_service_credentials_end_update` and
`exomem_cloud_cells_service_credentials_end_delete`, revoke a tenant's service credentials when its last cell that is not deleted is deleted. A re-key's
cutover keeps them, because the new cell still serves. While they are off,
a deleted account's service credentials stay live in the database, and the gateway still refuses them, because it serves only a tenant that has a cell
that is not deleted. Revoke each one through the operator API afterwards.

One trigger on `exomem_cloud_service_credentials`, `exomem_cloud_service_credentials_live_cell`, refuses a new service credential for a tenant
that has no cell that is not deleted, and locks that cell's row while the credential is inserted. While it is off, a request that overlaps a cell's
deletion can commit after the deletion's trigger ran, and its credential stays live for the tenant's next cell. After it is on again, revoke through
the operator API each live service credential of a tenant that has no cell that is not deleted.

A hand-typed grant or a disabled trigger is an emergency state, not a fix. After either statement:

1. Open a commit that changes the grants script or the guard so that the flow works under the lock.
2. Merge it. The migration job applies the grants script.
3. Run the undo of the statement, if the grants script has not already done so.
4. Run the catalog check "triggers that are missing or disabled" below. The expected result is no rows.
5. For statement 3, run the check "credential rows without a record" over the period of the outage.

### The issuance log

`exomem_cloud_issuance_log` holds one record for each credential that the web app inserts.
The credential is a token family, an access token, a refresh token, a service credential, a download ticket or a browser session. A record holds identifiers only.
These are the credential's `id` and kind, its grant, token family, client, tenant and user, and its expiry.
A record also holds its own time and the database role that wrote it. It holds no token, digest, secret, path or address. A record that the migration wrote for an older
row has `backfilled` set. Its `recorded_at` is the migration's time. The migration writes no record for a row whose end is more than 90 days old, because the prune
would delete the record at once.

The recording fails closed. A credential insert fails when its record cannot be written. The web app's role cannot read,
write or alter the log. The reconcile job calls `exomem_prune_issuance_log()` once a run. The function deletes at most
10,000 records whose credential expired, or ended, more than 90 days ago. A service credential has no expiry. Its
record stays open while the credential is live, and the prune never deletes it. When the credential is revoked, or its
row is deleted, the record's end becomes the database clock's time, and the prune deletes it 90 days later. A token
family's record ends the same way when the family is revoked or deleted, if that is before its expiry. The
session policy sets a token family's expiry, `EXOMEM_OAUTH_SESSION_MAX_DAYS` after sign-in (365 days by default, at most 730), and a refresh
token's expiry, `EXOMEM_OAUTH_REFRESH_IDLE_DAYS` (30 days by default, at most 90). The database bounds no expiry, so a role that
writes a far expiry only lengthens retention. A database trigger revokes a tenant's service credentials when its last cell that is not deleted is deleted, whichever release or job deletes it. The migration
also revoked once the credentials of every account that an earlier release had deleted. After the deletion, a
token family's record and a service credential's record last 90 days, and an access token's or a refresh token's record lasts
until 90 days after its own expiry. The longest
window after deletion is the refresh idle bound plus 90 days: 120 days by default, 180 at most. Only the schema owner deletes a record. The job's response reports the deleted counts as `issuancePruned.records` and
`issuancePruned.tickets`. A value of `null` means that part failed, and the log line `exomem-issuance: log retention
failed` names it. A failed part makes the job answer `503`, and the answer still carries `issuancePruned`. The prune runs
whatever the other lanes do.

#### Read it as the audit role

Connect as `substrate_audit` for these checks. It can read the issuance log,
the record of image changes, the identifier and creation time of each credential, and each tenant's
identifier and owner. Run the credential check on demand. It reads pages from the six
credential tables. Save the two checkpoints separately and only after their
queries succeed.

##### Credential rows without an issuance record

1. Read the migration time as the schema owner:
   `SELECT applied_at FROM schema_migrations WHERE version = '0132_exomem_issuance_log_and_download_tickets.sql';`.
   Use it as `install`. For the first sweep, use the same value as `checked_through`.
2. Read the settled time as the audit role: `SELECT clock_timestamp() - interval '1 hour';`. Use it as the fixed `credential_target`.
3. If the target is no later than `checked_through`, let the next check cover new time. For a live mint check, use the tenant's log page below.
4. For each row in the table, set `kind` and `credential_table` in psql. Start with `after_id` empty and `page` set to `10000` or a smaller positive number.

   | `kind` | `credential_table` |
   | --- | --- |
   | `token_family` | `exomem_oauth_token_families` |
   | `access_token` | `exomem_oauth_access_tokens` |
   | `refresh_token` | `exomem_oauth_refresh_tokens` |
   | `service_credential` | `exomem_cloud_service_credentials` |
   | `download_ticket` | `exomem_cloud_download_tickets` |
   | `browser_session` | `exomem_sessions` |

5. Run this query. It reads a page by credential identifier before filtering by time, so each pass checks only that page.

   ```sql
   WITH floor AS (
     SELECT greatest(:'install'::timestamptz, now() - interval '2160 hours') AS start_at
   ), credentials AS MATERIALIZED (
     SELECT id, created_at FROM :"credential_table"
     WHERE id >= coalesce(nullif(:'after_id', '')::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
       AND id IS DISTINCT FROM nullif(:'after_id', '')::uuid
     ORDER BY id LIMIT :'page'::integer
   ), bounds AS (
     SELECT greatest(start_at, :'checked_through'::timestamptz - interval '1 hour') AS lo,
            :'credential_target'::timestamptz AS hi,
            start_at
     FROM floor
   )
   SELECT (SELECT id FROM credentials ORDER BY id DESC LIMIT 1) AS next_id,
          bounds.start_at > greatest(:'install'::timestamptz, :'checked_through'::timestamptz) AS retention_gap,
          missing.id, missing.created_at
   FROM bounds
   LEFT JOIN LATERAL (
     SELECT credential.id, credential.created_at
     FROM credentials AS credential
     LEFT JOIN LATERAL (
       SELECT true AS present
       FROM exomem_cloud_issuance_log AS record
       WHERE record.credential_kind = :'kind' AND record.credential_id = credential.id
         AND record.recorded_at >= credential.created_at
       LIMIT 1
     ) AS matching ON true
     WHERE credential.created_at >= bounds.lo AND credential.created_at < bounds.hi
       AND matching.present IS NULL
   ) AS missing ON true;
   ```

6. Investigate rows with a credential identifier. Without a finding, the query returns one row with empty credential fields.
7. If `retention_gap` is true, record the skipped period as unverified. Older credentials can have pruned records.
8. Set `after_id` to `next_id` after a successful query. Repeat until `next_id` is empty, then move to the next credential kind.
9. After all six kinds finish, save `credential_target` as `checked_through`.

The time window includes the lower edge and leaves the upper edge to the
next sweep. The one-hour delay lets a transaction with the database's
creation time finish before the sweep reads its identifier range. A longer
open transaction or an explicitly backdated credential can fall outside
that coverage. The next sweep repeats the last hour. The credential and its
log record use the same snapshot in every page. An earlier issuance with the
same identifier cannot satisfy the check. A reuse with the same creation
time can match the old record. For older work, use the tenant's log page.

##### Recorded issuances

1. Start psql with `ON_ERROR_STOP` set. Set `prev_id`, `prior_before`, and `prior_after` from the last successful pass. For the first pass, use `0` and two `-infinity` timestamps.
2. Set `id_target` to `0` at the start of a sweep. Set `page` to `100000`, or a smaller positive number.
3. Run this block in one transaction. It reads one new page and replays recent records through the previous stop.

   ```sql
   BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
   SELECT statement_timestamp() AS sample_before,
          clock_timestamp() AS sample_after,
          coalesce((SELECT max(id) FROM exomem_cloud_issuance_log), 0) AS newest \gset
   SELECT greatest(:'prev_id'::bigint, coalesce(nullif(:'id_target'::bigint, 0), :newest)) AS target \gset
   SELECT least(:target, :'prev_id'::bigint + :'page'::bigint) AS hi \gset

   WITH records AS MATERIALIZED (
     SELECT id, credential_kind, tenant_id, user_id, database_role, backfilled
     FROM exomem_cloud_issuance_log
     WHERE id > :'prev_id'::bigint AND id <= :hi
     UNION ALL
     SELECT id, credential_kind, tenant_id, user_id, database_role, backfilled
     FROM exomem_cloud_issuance_log
     WHERE NOT backfilled AND id <= :'prev_id'::bigint
       AND recorded_at >= :'prior_before'::timestamptz - interval '1 hour'
       AND recorded_at <= :'prior_after'::timestamptz
   )
   SELECT 'other database role' AS finding, id, credential_kind, tenant_id, user_id
   FROM records WHERE NOT backfilled AND database_role <> 'substrate_app'
   UNION ALL
   SELECT 'user differs from tenant owner', record.id, record.credential_kind,
          record.tenant_id, record.user_id
   FROM records AS record
   JOIN exomem_tenants AS tenant ON tenant.id = record.tenant_id
   WHERE record.user_id <> tenant.owner_user_id;
   COMMIT;
   \echo prev_id=:hi prior_before=:sample_before prior_after=:sample_after id_target=:target
   ```

4. Investigate each returned finding. If a repeat shows the same identifier and finding, treat it as one finding.
5. Save all four values printed by the successful block. Keep `id_target` fixed until `prev_id` reaches it.

A new sweep captures the current greatest identifier. Later writes do not
move that sweep's target. A pruned stop does not change the numeric cursor.
The recorded time comes from the transaction's start, so it can differ from
identifier order. The replay uses the prior snapshot's time window and the
index on recorded time. With transactions open for at most one hour, a
record that committed after the previous snapshot can appear in the replay
even if its identifier is already behind the stop. Backfilled records were
written in a single transaction. The new pages cover them.

Read one tenant's records, newest first, a page at a time. Use it for an
incident, and for an owner who asks who held access. For the first page, use
the current greatest log identifier plus one as `before`. For the next
page, use the lowest identifier from the previous page.

```sql
SELECT id, recorded_at, credential_kind, credential_id, grant_id, family_id, client_id, expires_at
FROM exomem_cloud_issuance_log
WHERE tenant_id = :'tenant_id'::uuid AND id < :'before'::bigint
ORDER BY id DESC LIMIT 50;
```

#### Image changes

`exomem_cloud_image_changes` holds one line for each change of a cell's own image (`cell_desired`), of the image that the
controller reports for it (`cell_observed`), of the release image (`release`) and of the last good image (`last_good`).
Nothing deletes a line, and the web app and the controller can neither read nor write one. Read the newest lines as
`substrate_audit` or `substrate_observer`, a page at a time. For the next page, use the lowest identifier from the previous page as `before`.

```sql
SELECT id, changed_at, subject, cell_id, old_image, new_image, database_role
FROM exomem_cloud_image_changes
WHERE id < :'before'::bigint
ORDER BY id DESC LIMIT 50;
```

Compare each `release` and `cell_desired` line with the releases that the operator made. A line whose role is not
`substrate_app` for those two subjects, or not `exomem_cellctl` for the other two, came from a hand-typed statement.
A `cell_observed` image that no earlier `release`, `cell_desired` or `last_good` line names, and that did not run before
the migration, was started without the database. Treat it as an incident.

An image change fails when its line cannot be written. The cell keeps running as it is, and the release request or the
controller's pass reports the error.

#### Catalog checks

These five checks read the catalog and the grants. Run them with the range checks, and after every migration. Each one
is a finding when it returns a row. Run them as `substrate_audit`: they need no other right.

Triggers of this change that are missing or disabled. A row with a `NULL` state is missing. A state other than `O` is
disabled.

```sql
SELECT expected.table_name, expected.trigger_name, trigger.tgenabled AS state
FROM (VALUES
  ('exomem_oauth_grants', 'exomem_oauth_grants_identity_lock'),
  ('exomem_oauth_token_families', 'exomem_oauth_token_families_identity_lock'),
  ('exomem_oauth_access_tokens', 'exomem_oauth_access_tokens_identity_lock'),
  ('exomem_oauth_refresh_tokens', 'exomem_oauth_refresh_tokens_identity_lock'),
  ('exomem_cloud_service_credentials', 'exomem_cloud_service_credentials_identity_lock'),
  ('exomem_sessions', 'exomem_sessions_identity_lock'),
  ('exomem_oauth_clients', 'exomem_oauth_clients_identity_lock'),
  ('exomem_tenants', 'exomem_tenants_identity_lock'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_identity_lock'),
  ('exomem_oauth_grants', 'exomem_oauth_grants_delete_lock'),
  ('exomem_oauth_grants', 'exomem_oauth_grants_truncate_lock'),
  ('exomem_oauth_clients', 'exomem_oauth_clients_delete_lock'),
  ('exomem_oauth_clients', 'exomem_oauth_clients_truncate_lock'),
  ('exomem_tenants', 'exomem_tenants_delete_lock'),
  ('exomem_tenants', 'exomem_tenants_truncate_lock'),
  ('exomem_users', 'exomem_users_delete_lock'),
  ('exomem_users', 'exomem_users_truncate_lock'),
  ('exomem_cloud_service_credentials', 'exomem_cloud_service_credentials_delete_lock'),
  ('exomem_cloud_service_credentials', 'exomem_cloud_service_credentials_truncate_lock'),
  ('exomem_marketplace_reviewer_credentials', 'exomem_marketplace_reviewer_credentials_delete_lock'),
  ('exomem_marketplace_reviewer_credentials', 'exomem_marketplace_reviewer_credentials_truncate_lock'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_delete_lock'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_truncate_lock'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_service_credentials_end_update'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_service_credentials_end_delete'),
  ('exomem_cloud_service_credentials', 'exomem_cloud_service_credentials_live_cell'),
  ('schema_releases', 'schema_releases_owner_only'),
  ('schema_releases', 'schema_releases_owner_only_truncate'),
  ('exomem_cloud_issuance_log', 'exomem_cloud_issuance_log_owner_only'),
  ('exomem_cloud_issuance_log', 'exomem_cloud_issuance_log_owner_only_truncate'),
  ('exomem_cloud_download_tickets', 'exomem_cloud_download_tickets_update_lock'),
  ('exomem_oauth_token_families', 'exomem_oauth_token_families_issuance_record'),
  ('exomem_oauth_token_families', 'exomem_oauth_token_families_issuance_end_revoke'),
  ('exomem_oauth_token_families', 'exomem_oauth_token_families_issuance_end_delete'),
  ('exomem_oauth_access_tokens', 'exomem_oauth_access_tokens_issuance_record'),
  ('exomem_oauth_refresh_tokens', 'exomem_oauth_refresh_tokens_issuance_record'),
  ('exomem_cloud_service_credentials', 'exomem_cloud_service_credentials_issuance_record'),
  ('exomem_cloud_service_credentials', 'exomem_cloud_service_credentials_issuance_end_revoke'),
  ('exomem_cloud_service_credentials', 'exomem_cloud_service_credentials_issuance_end_delete'),
  ('exomem_cloud_download_tickets', 'exomem_cloud_download_tickets_issuance_record'),
  ('exomem_sessions', 'exomem_sessions_issuance_record'),
  ('exomem_cloud_image_changes', 'exomem_cloud_image_changes_owner_only'),
  ('exomem_cloud_image_changes', 'exomem_cloud_image_changes_owner_only_truncate'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_desired_image_insert_record'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_desired_image_update_record'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_observed_image_insert_record'),
  ('exomem_cloud_cells', 'exomem_cloud_cells_observed_image_update_record'),
  ('exomem_cloud_settings', 'exomem_cloud_settings_release_image_record'),
  ('exomem_cloud_rollout', 'exomem_cloud_rollout_last_good_image_record')
) AS expected(table_name, trigger_name)
LEFT JOIN pg_trigger AS trigger
  ON trigger.tgname = expected.trigger_name AND trigger.tgrelid = to_regclass(expected.table_name)
WHERE trigger.tgenabled IS DISTINCT FROM 'O';
```

Roles other than the table's owner that hold the trigger right on a table in the schema. A role with that right can run
its own code as the schema owner, and no guard holds against it. Revoke the right with `REVOKE TRIGGER ON <table> FROM
<role>`. The grants script revokes it on every run.

```sql
SELECT class.oid::regclass AS table_name,
       CASE WHEN privilege.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(privilege.grantee) END AS holder
FROM pg_class AS class
JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace AND namespace.nspname = current_schema()
CROSS JOIN LATERAL aclexplode(class.relacl) AS privilege
WHERE class.relkind IN ('r', 'p') AND privilege.privilege_type = 'TRIGGER' AND privilege.grantee <> class.relowner;
```

Roles that the web app's role is a member of. A membership can carry any right. The expected result is no rows.

```sql
SELECT pg_get_userbyid(roleid) AS member_of
FROM pg_auth_members WHERE member = 'substrate_app'::regrole;
```

Rights of the web app's role beyond what the grants script gives it. The grants script of an earlier release gives the
role select, insert, update and delete on every table. It runs again when a build of an earlier commit applies it: the
production build that was in flight at the merge, or a redeploy of an earlier commit. A dry run of the migration job
applies no grants. Each row is a right that the role must not hold, whether it holds the right itself or through `PUBLIC`
or a membership:

- any right on the log or on the record of image changes, at table level or on a column: select, insert, update, delete, truncate or references. The trigger right has its own check above;
- any right on the sequence that numbers the log's records;
- insert, update or delete on `schema_releases`, where the role keeps select;
- update of a ticket row, where the role keeps select, insert and delete;
- delete on a table whose rows the role never deletes;
- a table-wide update on a table that carries column rights only: grants, token families, access tokens, refresh
  tokens, service credentials, browser sessions, clients and tenants (design D2).

The expected result is no rows. A single column grant on a locked column is not listed, because the guard refuses the
change anyway. That includes the emergency statement 1.

```sql
SELECT forbidden.table_name, forbidden.privilege
FROM (VALUES
  ('exomem_cloud_issuance_log', 'SELECT'), ('exomem_cloud_issuance_log', 'INSERT'),
  ('exomem_cloud_issuance_log', 'UPDATE'), ('exomem_cloud_issuance_log', 'DELETE'),
  ('exomem_cloud_issuance_log', 'TRUNCATE'), ('exomem_cloud_issuance_log', 'REFERENCES'),
  ('exomem_cloud_image_changes', 'SELECT'), ('exomem_cloud_image_changes', 'INSERT'),
  ('exomem_cloud_image_changes', 'UPDATE'), ('exomem_cloud_image_changes', 'DELETE'),
  ('exomem_cloud_image_changes', 'TRUNCATE'), ('exomem_cloud_image_changes', 'REFERENCES'),
  ('schema_releases', 'INSERT'), ('schema_releases', 'UPDATE'), ('schema_releases', 'DELETE'),
  ('exomem_cloud_download_tickets', 'UPDATE')
) AS forbidden(table_name, privilege)
WHERE CASE
  WHEN forbidden.privilege IN ('DELETE', 'TRUNCATE')
    THEN has_table_privilege('substrate_app', to_regclass(forbidden.table_name), forbidden.privilege)
  ELSE has_any_column_privilege('substrate_app', to_regclass(forbidden.table_name), forbidden.privilege)
END
UNION ALL
SELECT 'exomem_cloud_issuance_log_id_seq', privilege.name
FROM (VALUES ('USAGE'), ('SELECT'), ('UPDATE')) AS privilege(name)
WHERE has_sequence_privilege('substrate_app', pg_get_serial_sequence('exomem_cloud_issuance_log', 'id'), privilege.name)
UNION ALL
SELECT forbidden.table_name, forbidden.privilege
FROM (VALUES
  ('exomem_oauth_grants', 'UPDATE'), ('exomem_oauth_token_families', 'UPDATE'),
  ('exomem_oauth_access_tokens', 'UPDATE'), ('exomem_oauth_refresh_tokens', 'UPDATE'),
  ('exomem_cloud_service_credentials', 'UPDATE'), ('exomem_sessions', 'UPDATE'), ('exomem_oauth_clients', 'UPDATE'),
  ('exomem_tenants', 'UPDATE'),
  ('exomem_oauth_grants', 'DELETE'), ('exomem_oauth_clients', 'DELETE'), ('exomem_tenants', 'DELETE'),
  ('exomem_users', 'DELETE'), ('exomem_cloud_service_credentials', 'DELETE'),
  ('exomem_marketplace_reviewer_credentials', 'DELETE'), ('exomem_cloud_cells', 'DELETE')
) AS forbidden(table_name, privilege)
WHERE has_table_privilege('substrate_app', to_regclass(forbidden.table_name), forbidden.privilege)
ORDER BY 1, 2;
```

If a row appears:

1. Open the "Actions" tab of the repository and select the workflow `migrate-database`.
2. Select "Run workflow" for `main`, clear "List the pending migrations and change nothing", and run it.
3. Wait for the green run. Its grants script takes back each right that the role holds by its own grant.
4. Run the check again. The expected result is no rows.
5. If a row remains, wait for any running build of an earlier commit to end. Then run the job and the check again.
6. If a row still remains, the right comes through `PUBLIC` or a membership. Revoke it from that holder.
7. Run the check again. The expected result is no rows.

Create rights and schemas. A role that can create a schema can run its code as the schema owner, with no trigger right.
The first query lists each role that holds a create right on the database, or on a schema outside `pg_catalog` and `information_schema`.
It counts a right held directly or through a membership.
It leaves out a superuser, the schema owner and `pg_database_owner`.
The second lists each schema that another role owns. Revoke each right, and drop each schema that a role created.

```sql
SELECT 'database' AS target, role.rolname AS holder
FROM pg_roles AS role
WHERE has_database_privilege(role.oid, current_database(), 'CREATE')
  AND NOT role.rolsuper AND role.rolname NOT IN ('substrate_owner', 'pg_database_owner')
UNION ALL
SELECT namespace.nspname, role.rolname
FROM pg_namespace AS namespace
CROSS JOIN pg_roles AS role
WHERE namespace.nspname NOT IN ('pg_catalog', 'information_schema')
  AND namespace.nspname NOT LIKE 'pg\_toast%' AND namespace.nspname NOT LIKE 'pg\_temp\_%'
  AND has_schema_privilege(role.oid, namespace.oid, 'CREATE')
  AND NOT role.rolsuper AND role.oid <> namespace.nspowner
  AND role.rolname NOT IN ('substrate_owner', 'pg_database_owner');

SELECT namespace.nspname, pg_get_userbyid(namespace.nspowner) AS owner
FROM pg_namespace AS namespace
WHERE namespace.nspname NOT LIKE 'pg\_temp\_%' AND namespace.nspname NOT LIKE 'pg\_toast\_temp\_%'
  AND namespace.nspowner <> 10
  AND pg_get_userbyid(namespace.nspowner) NOT IN ('substrate_owner', 'pg_database_owner');
```

#### Size and retention

Compare the log's size with the estimated record count. The count comes from
the planner and lags until the next analyse.

```sql
SELECT pg_size_pretty(pg_total_relation_size('exomem_cloud_issuance_log')) AS size,
       (SELECT reltuples::bigint FROM pg_class WHERE oid = 'exomem_cloud_issuance_log'::regclass) AS estimated_records;
```

Read how far the prune is behind. The count stops at 100,001, so the read stays short when the prune has failed for
long. A result of 100,001 means at least ten runs of backlog. Check the reconcile job's `issuancePruned.records`, and
the log line `exomem-issuance: log retention failed`.

```sql
SELECT count(*) AS past_retention
FROM (SELECT 1 FROM exomem_cloud_issuance_log
      WHERE expires_at < now() - interval '2160 hours' LIMIT 100001) AS stale;
```

A log that holds twice the size that the count of live credentials predicts needs a look at the prune first. The
retention period is a constant inside the function, so a change needs a migration.

### Download ticket rows

A download ticket is a signed message that names a token family, a grant, a path digest and an expiry. The web app stores one row in `exomem_cloud_download_tickets` before it redirects to the ticket's address.
The insert uses `ON CONFLICT DO NOTHING` on the key `(family_id, path_sha256, expires_at)`. Two tickets with the same three values share one row and
one record. The gateway serves a ticket only when that row exists and has not expired. The gateway checks it inside the
statement that finds the ticket's login, so a download makes no extra database round trip.

- A ticket that has no row, or whose path, token family or expiry differs from the row, gets `401 DOWNLOAD_TICKET_INVALID`
  from the gateway. The owner asks for the download again.
- The web app's role may select, insert and delete ticket rows. The gateway's role reads `family_id`, `path_sha256` and
  `expires_at`. No role can update a row.
- A ticket authorises a download for at most one day. Expired rows stay in the table until cleanup.
- The reconcile job deletes up to 1000 expired rows a run through the index on `expires_at`.
- The row table has no foreign key and holds no grant. The recording trigger reads the grant, the tenant and the user
  through the token family. An insert for a family that does not exist fails, because the recording fails closed. A role
  that can insert a row can name another tenant's family, and the gateway then admits the ticket. The issuance log
  records that insert, like every credential.

#### Deploy and rollback order

A ticket signed by a web release that stores no row is refused by a gateway that requires one. The two releases
therefore move in a fixed order. Every gateway image built from `main` after the merge requires ticket rows, whatever
else it changes, so the hold in step 2 covers every gateway roll. One day is the longest lifetime of a ticket, so after
it every ticket in use has its row.

1. Merge the change. The migration job creates the ticket table. The web release then stores a row for each ticket.
2. Hold every gateway roll for at least one day after the web release serves.
3. Roll the gateway release that requires ticket rows. The expected result is that downloads keep working.

To roll back, reverse the order:

1. Roll the gateway back to its previous image first. That image ignores ticket rows.
2. Roll the web app back past this change only after the gateway has rolled back.

A gateway that requires rows and a web release from before this change refuse every download until one of them moves.

## External scheduler

Vercel Hobby rejects cron expressions that run more than once per day, so the
frequent Exomem jobs are absent from `vercel.json`. The Exomem platform chart
deploys them from its own schedule file,
`infra/helm/platform/files/exomem-hosted-schedules-v1.json` in the Exomem
repository, as K3s CronJobs. `ops/exomem-hosted-schedules.json` here is the
Substrate-side copy of that contract. Each job calls `https://substratesystems.io`
with `Authorization: Bearer <EXOMEM_HOSTED_SCHEDULER_SECRET>`:

- `/api/cron/exomem-access-delivery`;
- `/api/cron/exomem-reconcile`, which runs Paddle reconciliation, the Cloud
  sweep (checkout expiry, desired-state reconcile, cancellation notices and the
  Cloud deletion finish) and the OAuth sweep (expired credential deletion and
  client retirement; see "Client slots and retirement").

The chart's schedule file sets how often each job runs.

The scheduler receives only the active dedicated secret. It never receives
`CRON_SECRET`, the previous receiver secret, or database, Paddle, cell or
browser credentials. The contract pins GET, redirect rejection, timeouts,
`Forbid` concurrency, deadlines, attempts, job history, content-free metrics
and alert thresholds.

To rotate the dedicated bearer:

1. In Vercel, set the new value as `EXOMEM_HOSTED_SCHEDULER_SECRET` and the old value as `EXOMEM_HOSTED_SCHEDULER_SECRET_PREVIOUS`, then redeploy.
2. Update the SOPS-encrypted K3s scheduler Secret to the new value, and apply the platform release.
3. Prove that every scheduled route succeeds with the new value.
4. Remove `EXOMEM_HOSTED_SCHEDULER_SECRET_PREVIOUS` from Vercel and redeploy.
5. Prove that the old value returns `401` and unrelated cron routes still require `CRON_SECRET`.

Generate a control-plane key without printing raw bytes in shell history:

```bash
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
```

## Paid checkout and reconciliation

Paddle is a billing adapter, never a cell runtime dependency. A paid invite
redemption creates the owner, tenant, an `awaiting_checkout` Paddle entitlement
and one cell row with `desired_state = stopped`. That row holds its Cloud
capacity slot, and cellctl creates nothing for a row that has never run. Home
then creates or resumes a server-selected checkout for `EXOMEM_PADDLE_PRICE_ID`.
The browser cannot select a product, price, tenant, environment or return URL.

A verified active or trialing subscription event makes the entitlement active.
The Cloud reconcile then sets the row to `running`. Duplicate and stale events
change nothing. A tenant still `awaiting_checkout` after 7 days is expired: the
sweep cancels its pending transaction and sets the row to `deleted`, unless
Paddle reports the transaction completed.

A transaction return is accepted only when its exact transaction ID and
provider environment are already bound to the signed-in owner. A settled or
canceled return clears or promotes only the recorded binding. It never creates
a replacement transaction.

Keep the shared Paddle destination at
`$EXOMEM_PUBLIC_BASE_URL/api/webhooks/paddle`, its `PADDLE_WEBHOOK_SECRET`, and
the `transaction.completed` and subscription `created`, `activated`, `updated`,
`past_due`, `paused`, `resumed` and `canceled` events. Rotate the secret on the
destination and the deployment together, or deliveries fail verification.
Provider identifiers stay in Substrate's tables and never reach a cell.

The reconcile job also checks each due Paddle subscription under a 30-second
lease, at most once per six hours after a success. Failures retry from one
minute with exponential backoff capped at six hours. If paid rows exist but the
Paddle configuration is missing or a stored reference belongs to another
environment, the job returns a stable `503` before any Paddle call.

### A lapsed cell that waits for Paddle

When an ended owner's kept window ends, the reconcile job deletes the cell only
after Paddle settles the transaction still bound to it. Until then the cell
stays read-only and holds its Cloud place, and the job counts it in
`cellsWaitingForPaddle`. If that count stays above zero after Paddle is
reachable again:

1. Find the transaction ID in the tenant's `exomem_entitlements.provider_transaction_ref`.
2. Cancel that transaction in the Paddle dashboard, unless it is paid.
3. Wait for the next reconcile run.

The job reads the cancelled transaction, clears the binding and deletes the
cell. A paid transaction resumes the owner instead; do not cancel it.

## Invitations

### Start admission

`POST /api/exomem/access/start` (and its earlier path `/access/magic-link`)
serves new and returning people. Every request with a well-formed address that
passes Turnstile gets the same `202`, and the email carries the outcome. An
address that a browser accepts but the server cannot use, such as
`person@localhost`, gets `400 invalid_email` after Turnstile, and the form asks
the person to check it. That answer depends on the address's shape only, so it
reveals nothing about any account. Every request that passes the rate limits
ends with one outcome email: it queues one, unless a waiting or invited address
repeats a request in the same fixed 15-minute window, when the email queued
earlier in that window stands. An owner gets a sign-in code. An address
with an open operator invitation and no account gets an invitation-waiting
email. It carries a code of its own for that browser and the date the
invitation expires, and the address does not join the waitlist. The request
never replaces the invitation's own link, so the operator's invitation email
keeps working whoever submits the address. Every code works only in the browser
window that asked for it, until the time the email prints, 15 minutes after the
request. A code email still queued at that time is cancelled, not sent. The
invitation keeps its expiry, kind and place in capacity. A repeat request inside
the same fixed 15-minute window queues nothing new, and the code of that window's
email moves to the browser of the repeat request. If an invitee reports that
their invitation link no longer opens the invitation, check that the invitation
is live with `GET /api/exomem/admin/invites`. Anybody else follows `EXOMEM_SELF_SERVE_ADMISSION`:

- `waitlist`: a waitlist place. This is the default, including an unset or
  unrecognized value. The retired `closed` value also reads as `waitlist`.
- `open`: a start link while Cloud has a free place and nobody is waiting,
  else a waitlist place. Each reconcile tick promotes the oldest waiting
  people into free places.

The sign-in canary's waitlist entry (see "Functional health") is never
promoted, and it does not count as somebody waiting, so it never delays a
newcomer's start link in `open` mode.

`open` mode also paces admissions: at most
`EXOMEM_SELF_SERVE_ADMISSIONS_PER_HOUR` start links an hour (default 5), for
newcomers and promotions together, whatever the address. Past it, a newcomer
gets a waitlist place exactly as when Cloud is full, and promotion waits for
the next hour. Each refusal logs `access.start.admission_paced`, content-free.
To admit people faster, raise the pace and redeploy.

A free place is a freshly observed Cloud slot that no live cell and no unused
invitation holds. Every invitation counts, whatever its kind, and one address
counts once. Start links expire after 48 hours. A person who asks again while
they hold a live start link gets another link with the same expiry. Using any
of their links revokes the others. A waiting person who asks again keeps their
place and gets a still-waiting email. It gives no queue position. The system
queues at most one per entry in each fixed 15-minute window.

Three limits can refuse a start request, whatever the address's state: the
network (20 an hour), the browser (1 a minute) and the address (5 an hour).
The `202` then carries `limitedBy` set to `ip`, `browser` or `address`, and
`retryAfterSeconds`. The body always carries `limitedBy`, `null` when no limit
refused the request, so the body keys and the response time stay the same.
`retryLimited` repeats `limitedBy !== null` for a page loaded before `limitedBy`
existed. Each limit says that this request sent no email. No limit says
that the address was emailed. The page gives the wait in words,
such as "in 59 minutes". The limits come before every branch, so they do not
reveal whether an address has an account. Each refused request logs
`access.start.suppressed` with `limit` set to the limit, and never the address.

Emails for start links, waitlist places, promotions, the unpaid-hold
reminder and the account lifecycle (emails 03 to 07) go through
`exomem_email_outbox`. A request that queues an email due now sends it as soon
as its transaction commits: start requests, operator invitations and email
changes. The send runs after the response, under the same lease, re-check and
retry rules as the job. When it fails or never runs, the row stays queued and
the access-delivery job sends it at its next run. The job does not claim a row
while the request's lease holds, so one row is not sent twice. Rows that are
not due yet, such as a reminder, go through the job only.

The access-delivery job sends at most 20 per run, and sends the waitlist,
still-waiting and invitation-waiting emails only when no other email is ready.
It retries a failed send after 1, 2, 4 and up to 60 minutes. An email with a deadline, such as a
start link, retries until that deadline. An email without one, such as 07,
stops after 10 attempts. When Brevo refuses the request (`400`, `413` or
`422`), the row records `EMAIL_REFUSED`. A refused waitlist or still-waiting
email fails at once, and the person keeps their place. Every other refused email retries,
because a refusal can come from our own account, such as an unvalidated
sender. Email 07 also waits, with no limit,
until cellctl has deleted every cell of the account. A wait counts no attempt.
For what became of each email after the provider accepted it, see "Email
delivery" below. To see what is stuck, run:

```sql
SELECT kind, state, last_error_code, count(*)
FROM exomem_email_outbox
WHERE state IN ('pending', 'leased', 'failed')
GROUP BY kind, state, last_error_code;
```

Retention runs on its own. The access-delivery job clears the address of an
outbox row 30 days after the row settles. It also deletes provider delivery
events 30 days after receipt, at most 1,000 per run. The reconcile job deletes a
person's waitlist entry and unused start links 180 days after the later of
their last request and their last start link's expiry, unless the address
owns an Exomem. It keeps used start links and operator invitations. Account
deletion removes every outbox row of the account and every row for the
owner's address, then queues email 07.

#### Release

Start admission ships only in the same deploy as the web journey that calls
it. The start route and its earlier path refuse a request without a Turnstile
token, so the sign-in form of an older web app stops working.

1. Confirm that the deploy contains the journey's start form, which sends a
   Turnstile token made with the action `start`.
2. Confirm that the deploy contains the `/exomem/setup` page, where a paid
   redemption continues.
3. Set `EXOMEM_TURNSTILE_SECRET_KEY` and
   `NEXT_PUBLIC_EXOMEM_TURNSTILE_SITE_KEY` from one Turnstile widget whose
   hostnames include every app host: `substratesystems.io`, and
   `evermatter.ai` before sign-in moves there. The `turnstile-secret` and
   `turnstile-site-key` bindings in `contracts/bws-exomem-production-v1.json`
   select that widget's values.
4. Deploy with `EXOMEM_SELF_SERVE_ADMISSION=waitlist`; new addresses receive a waitlist place.
5. Request a sign-in code for an owner account from the start form. The
   owner receives one sign-in email.
6. Verify that an invited subscriber reaches production Home with working memory and the correct offer; keep admission on `waitlist`.
7. Before opening, publish the subscription Terms and announce the admission change; users can read the purchase conditions.
8. Set `EXOMEM_SELF_SERVE_ADMISSION=open` and redeploy; Cloud admits people when capacity and queue order permit.

To pause admission, set `EXOMEM_SELF_SERVE_ADMISSION=waitlist` and redeploy.
Existing owners can still request sign-in codes. Waiting people keep their places.

### Unlock sign-in codes

Wrong sign-in codes and start requests spend budgets, and while one is spent
the code route refuses every code it covers, the right one too, or the start
route sends no new code. Codes are the only way to sign in, so a spent budget
blocks new sign-ins; browsers already signed in and connected apps keep
working. The budgets are in `rate-limit.ts`:

- per browser that signed in to the account before (its device cookie,
  `sign-in-device.ts`): 20 wrong codes a day and 5 start requests an hour.
  Such a browser spends only these, and its code is never replaced from
  another browser, so a stranger on another network cannot lock it out. Once
  its wrong-code budget is spent, it counts as an unknown browser;
- per account, or per new person's email address, for every unknown browser:
  20 wrong codes a day, and 5 start requests an hour for the address;
- per network address: 50 wrong codes an hour from unknown browsers, and 20
  start requests an hour.

So wrong codes are bounded at 20 a day per account plus 20 per browser that
signed in to it. A stranger who knows an address can spend the account's 20
each day and the address's start budget each hour. That holds out every
browser without a valid device cookie for the account: one that never signed
in, such as a new phone or a newly added assistant's sign-in window, one that
signed out or signed in to another account since, and one last signed in more
than 400 days ago. Each of the stranger's requests emails the owner a code the
owner did not ask for. Nothing automatic can tell the owner from the stranger, so the
person asks for the unlock. After codes from two of their emails were refused,
the code step links them to support.

An unlock gives anyone guessing at the account 20 more tries, so it acts only
on a reply to the operator's own message to the address. A message that only
shows the address as its sender proves nothing: the sender can be forged. When
a person reports that every code they type is refused:

1. Send a new message to the account's email address that asks the person to confirm the request.
2. Wait for a reply to that message. Do nothing on any other message, whatever address it shows.
3. Ask for their network address if they know it.
4. Send the unlock. Leave out `networkAddress` when it is unknown.
   Run the `read` line first, alone. Type the address at its prompt and never
   into the command: it can hold an apostrophe, which the shell would read.
   ```bash
   read -r -p "Email: " EMAIL
   jq -n --arg email "$EMAIL" '{email: $email, networkAddress: "203.0.113.7"}' |
     curl -sS -X POST "$EXOMEM_PUBLIC_BASE_URL/api/exomem/admin/sign-in-unlock" \
       -H "Authorization: Bearer $EXOMEM_ADMIN_TOKEN" -H "Content-Type: application/json" \
       --data @-
   ```
5. Tell the person to ask for a new code and type it in the window that asked. Say nothing about whether the address has an account.

The response is `{"success":true,"spent":[...],"account":<true|false>,...}`.
The unlock clears every budget that can hold that person's sign-in shut: the
account's and the email address's wrong-code budgets, the address's start
budget and, when given, the network address's wrong-code and start budgets. A
browser that spent its own wrong-code budget counts as unknown, so the cleared
account budget reaches it too. `spent` names the budgets that had reached their
limit in their current window, the ones that were refusing. An empty `spent`
means none was refusing, so the refusal has another cause: a code typed in
another browser, an older email, or a code past the time its email prints.
`account` says whether the address owns an account; it is for the operator
only, and the reply to the person never repeats it. The unlock signs nobody in
and changes no code or session.

The unlock does not restore access. It deletes the budgets' rows, and a
determined automated stranger, who solves the bot check, drops the receipt
cookie and rotates full IPv6 addresses, can spend them again right after it.
Against such a stranger, a browser without a valid device cookie may never get
a working code, and no operator action guarantees one. The person's way in is
a browser that still holds a valid device cookie for the account. Link
sign-in shared the address's start budget, but holding new browsers out is now
cheaper, because a link bypassed the account's failure budget.

#### Before you deploy migration 0111

Migration 0111 adds two columns to `exomem_access_tokens` and builds one partial
index on the table (account and expiry, unused and unrevoked rows only), inside
the migration's transaction. The build reads every row. Writes to the table,
which every sign-in request makes, wait while the index builds. Before you deploy the
release that contains it:

1. Run this read-only query against the production database:
   ```sql
   SELECT reltuples::bigint AS estimated_rows
   FROM pg_class
   WHERE relname = 'exomem_access_tokens';
   ```
2. If the table holds fewer than one million rows, deploy as usual.
3. Otherwise, deploy in the quietest hour, and expect sign-in requests to wait
   for the index build, which grows with the row count.

If the table lock is not free within five seconds, the migration fails and
rolls back, and you can deploy again.

### Passkeys and authenticator apps

An owner can add passkeys, security keys and one authenticator app. An
account that holds one of them signs in with its emailed code and then a
second step. The OpenSpec change `add-sign-in-passkeys` holds the design.

Settings, read in `sign-in-factor-settings.ts`:

- `EXOMEM_SIGN_IN_FACTORS`: `on` offers passkey sign-in, the recommendation
  on Home and the first factor. Any other value is `off`. An account that
  already holds a factor, or waits for one after a recovery, keeps every rule
  whatever the switch says.
- `EXOMEM_PASSKEY_RP_ID`: `evermatter.ai` in production. Never change it: a
  new value orphans every passkey. Passkeys are offered only while the public
  base origin sits under it.
- `EXOMEM_PASSKEY_ORIGINS`: the origins a passkey response may name,
  comma-separated. Unset, it is the public base origin alone.
- `EXOMEM_TOTP_SEED_KEYS`: the authenticator-app key ring, `id:key` pairs
  separated by commas, each key 32 random bytes in unpadded base64url. The
  first key seals new secrets. Every key opens the secrets it sealed.

The database enforces the core rule. Migration 0112 adds a trigger on
`exomem_sessions`: for an account with an active passkey or an authenticator
app, it refuses an owner session whose methods name no factor that the
account holds. While an account waits for a new factor after a recovery, the
trigger refuses every owner session. Marketplace reviewer accounts are exempt
and cannot hold a factor.

The unlock in "Unlock sign-in codes" clears the budgets that wrong
authenticator-app codes spent at the second step, and nothing more: it removes
no factor and signs nobody in.

#### The sign-in reset

An owner who loses every factor is not locked out while
`EXOMEM_SIGN_IN_RESET=on` and the account's keys-side lock is off. From "Lost
everything?" on the sign-in's second step or the recovery view, they start a
reset on a pending sign-in: it waits seven days, then they finish it from the
same flow with a fresh emailed code. The finish revokes every passkey with the
cause `reset`, removes the app and every code key, ends every earlier session
and pending sign-in, revokes every assistant grant, and signs the browser in
on the emailed code — the same landing state as a recovery. The OpenSpec
change `add-sign-in-reset` holds the design.

Preconditions: the account must hold a factor, `records.wired` must be
true and the keys side's lock off — the factor, `wired` and lock reads
are enforced in `sign-in-reset.ts`, while `wired` is a contract the keys
side holds, meaning the records are real AND the keys side's lock-on
write takes the tenant row `FOR UPDATE` and re-checks its session and
passkeys under it, which is what makes the finish's lock read atomic.
"Lock on" means every lock state from the first wrap of memory under
sign-in's passkeys or code keys onward — enrolment or conversion in
progress counts; the state does not live in this database, so a lock
coming on mid-wait is cancelled only when a finish meets it here, and
the change that lands the state adds the cancel trigger in the same
migration. The lock's own recovery outranks a reset, and
a finish under it cancels the reset with reason `lock`, which commits
before the refusal answers; a finish with the records unwired refuses
with its own error, not the lock's, and leaves the reset waiting. One
waiting reset per account; an owner-proved cancel sets the account's
`sign_in_reset_blocked_at`, which refuses every new start until the
account email changes, an owner lifts it on Home after a fresh factor
check, or 180 days pass (`SIGN_IN_RESET_BLOCK_MS`).

Notices. The owner's email hears of every phase: `sign_in_reset_started`,
`sign_in_reset_reminder` 24 hours before due, `sign_in_reset_due` when the
wait ends, and one ended notice — `sign_in_reset_cancelled`,
`sign_in_reset_expired` or `sign_in_reset_finished` — sent by the minute
sweep, which also marks `notified_at` so a repeated sweep sends nothing
twice. The started, reminder and due emails carry no link to the
`/exomem/reset` page and show its address as text for the owner to type —
the wordmark still links Home and mail clients may auto-link the typed
address, but a lookalike "cancel your reset" mail has no cancel link to
imitate; the cancelled email names no page. A connected cell hears a
`scheduled` account notice before due and an `active` one after it, unless
an incident is active — an incident goes first and hides it only while it
is active.

Read a waiting reset:

```sql
SELECT state, requested_at, due_at, closes_at, cancel_reason, owner_proved,
       request_device_id, notified_at
FROM exomem_sign_in_resets WHERE tenant_id = $1;
```

`waiting` is the only live state. `cancel_reason` is one of `factor_sign_in`,
`factor_check`, `recovery`, `app_code`, `code_key`, `lock`;
`owner_proved` is generated from the reason — every reason but
`lock` is owner-proved — and gates the block trigger on
`sign_in_reset_blocked_at`. Home offers no own cancel: a fresh factor
check there cancels by trigger with reason `factor_check`, and the
mailbox alone proves no factor.
`request_device_id` names the sign-in device that asked,
when known.

The cancel page (`/exomem/reset`) takes the account's typed email with two
consecutive authenticator-app codes or a recovery-code signature — and the
page and its routes answer 404 until the keys side's records are wired:
no reset can exist before then, and the routes would only expose the
enumeration oracles. The app-code tries and the code-key challenge are
each bounded per network plus the typed address (IPv6 per /48 prefix,
IPv4 per address), and a generous per-network lane (200 an hour) draws on
all three routes whatever address is typed; the code-key proof itself
draws no per-address lane — a 128-bit secret needs no guessing bound —
but a spent per-network lane refuses even a right signature from that
network. Neither touches the account's budgets or the
app lock; a mailbox holder on the owner's own network can spend both of
that network's cancel-page lanes for the owner's address, and the owner
then cancels from another network or by a passkey sign-in on Home. The operator cannot finish or cancel a reset for the
owner. The finish path runs only on an emailed-code pending sign-in and a
fresh emailed code — an invitation's pending proves no emailed code — there is no operator route, and the table's CHECKs and triggers
keep a reset's own state machine honest. If an owner asks, the answers are
the cancel page with the account email and two app codes or a recovery
code, a factor check on Home, or waiting for the window to expire.

#### Turn the factors on

1. Make a seed key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
2. Store it in BWS as `k1:<key>` under the production binding for `EXOMEM_TOTP_SEED_KEYS`.
3. Set `EXOMEM_PASSKEY_RP_ID=evermatter.ai` and `EXOMEM_TOTP_SEED_KEYS` on the web app.
4. Set `EXOMEM_SIGN_IN_FACTORS=on` only after sign-in serves from `evermatter.ai` and the real-device checks of the change pass.
5. Redeploy, then add a passkey and an authenticator app to the test account. Home lists both.

To stop new enrolments, set `EXOMEM_SIGN_IN_FACTORS=off` and redeploy.
Accounts that hold a factor keep their second step.

#### Rotate the authenticator-app seed key

1. Make a new key as in step 1 above.
2. Put the new pair first in `EXOMEM_TOTP_SEED_KEYS` and keep every old pair after it.
3. Redeploy. New secrets are sealed with the new key, and old ones still open.
4. Count the secrets each key still seals:
   ```sql
   SELECT secret_envelope->>'kid' AS key_id, count(*)
   FROM exomem_totp_authenticators
   WHERE removed_at IS NULL
   GROUP BY 1;
   ```
5. Remove an old pair only when its count is zero. A removed key leaves its apps unable to sign in.

#### Roll back

Never roll the web app back below the release of #414, which added the
refusal. A build before it signs in an account that holds a passkey with the
emailed code alone, and changes any account's email with the session alone.

A rollback from a later build to that release locks out every account that
holds a factor: the release refuses their emailed code and cannot run the
second step. They can sign in again after the next roll forward. Browsers
already signed in keep working.

The #414 release changes the email of an account without a factor with the
session alone. Later builds ask such an account for a code from its current
address first.

### Historical invitation cutover

The retired self-serve route returns `410`. The one-time revocation of its
historical invitations applied only before the first admission deployment.
It is not a release prerequisite now: those rows also contain live start links.
Do not repeat the historical bulk revocation after admission has shipped.

### Issue an invite

1. Open `/exomem/operator` directly; it is absent from public navigation and the sitemap.
2. Paste `EXOMEM_ADMIN_TOKEN` into the page. The page holds it only until refresh or "Lock".
3. Enter one email and choose the "Access": "Paid", "Friend (paid, friend price)" or "Covered (complimentary)".
4. For a friend or covered invitation, enter the inviter's name. "Covered" also needs its own confirmation.
5. Send the invitation. The page then refreshes its capacity figures.

The page shows "Cloud places free" from the same count that admission uses.
It shows "Unknown" when no fresh Cloud capacity observation exists. Every
invitation, paid or complimentary, needs a free place when it is issued, and
again when it is redeemed. An invitation to an address that already holds a
Cloud cell needs no place. When Cloud capacity is full, issue returns
`CAPACITY_UNAVAILABLE`, and redemption returns `HOSTED_ADMISSION_CLOSED` and
leaves the invite unconsumed. Keep a place free before you invite an app
directory reviewer.

The authenticated API is the non-browser fallback. Keep the operator token out
of logs and chat transcripts. Run the `read` line first, alone. Type the address
at its prompt and never into the command: it can hold an apostrophe, which the
shell would read.

```bash
read -r -p "Email: " EMAIL
jq -n --arg email "$EMAIL" '{email: $email, kind: "standard"}' |
  curl --fail-with-body \
    -X POST "$EXOMEM_PUBLIC_BASE_URL/api/exomem/admin/invites" \
    -H "Authorization: Bearer $EXOMEM_ADMIN_TOKEN" \
    -H 'Content-Type: application/json' \
    --data @-
```

`kind` is `standard`, `friend` or `covered`. A friend or covered invitation
also needs `inviterName`.

The response contains only an opaque invite ID and request ID. Brevo sends the
token in the URL fragment, so request logs never contain it. A complimentary
redemption creates a cell row with `desired_state = running`.

### A first subscription that disagrees with its checkout

Checkout sells the friend price only to a tenant that holds a friend offer.
When Paddle reports a new subscription whose friend price disagrees with
that, the web app logs `exomem_paddle_friend_price_mismatch` with the tenant
ID. It activates the subscription as Paddle reports it and records no friend
offer from it. Compare the subscription's price and discount in the Paddle
dashboard with the tenant's checkout, and correct the subscription there.

Never add a trial period to the friend price in Paddle. A free trial charges
nothing at checkout, and the web app refuses a friend checkout that charges
nothing with `EXOMEM_FRIEND_DISCOUNT_INVALID`, so no friend could subscribe. A
paid trial passes that check, and the friend then pays another first amount
than the friend price.

### Remove a friend price

A tenant's friend offer makes every later checkout carry the friend discount.
To end an owner's friend price:

1. Remove the friend discount from the owner's subscription in the Paddle dashboard.
2. Wait until the account no longer shows the friend price. Home's plan row
   drops "friend price", and this statement returns a discount other than the
   friend discount, or none:

   ```sql
   SELECT provider_discount_id FROM exomem_entitlements WHERE tenant_id = '<tenant id>';
   ```

3. Run this statement against the production database, with the owner's tenant ID:

   ```sql
   UPDATE exomem_tenants SET friend_offer_invite_id = NULL, updated_at = now()
   WHERE id = '<tenant id>';
   ```

Do step 3 only after step 2. Until the account stores Paddle's event without
the discount, a delayed Paddle event that still carries the discount can record
the offer again. Without step 3, a resubscribe after the subscription ends
charges the friend price again.

### Production sign-in proof

The workflow `production-sign-in.yml` signs the address `signin-test@evermatter.ai` in at
evermatter.ai once a day. It reads the emailed code from the test inbox Worker
(`infra/test-inbox-worker`, which its README describes). The spec
`e2e/production-sign-in/sign-in.spec.ts` lists its cases and what each proves.

The coded sign-in skips the start form's bot check. The start route skips Turnstile only when the
typed address is in `EXOMEM_SIGN_IN_PROOF_ADDRESSES` and the request's
`x-evermatter-sign-in-proof` header matches `EXOMEM_SIGN_IN_PROOF_SECRET`. Every start and
code-failure rate limit still applies. Each use logs `access.start.challenge_exempted`; nothing
reads or alerts on that event yet. Two other cases load the real bot check without submitting, and
show that the server refuses a start request for the test address without a Turnstile token.

Threat model:

- `TEST_INBOX_TOKEN` is the bigger secret. With it alone, a person can read every code that the
  test address receives, ask for a code in their own browser and sign in to the test tenant.
  Keep the test tenant free of data. Each run opens one session and ends it by signing out, and
  spends two code failures; it stores nothing in the tenant.
- `SIGN_IN_PROOF_SECRET` alone lets a caller send start requests for the test addresses without
  the bot check, within the per-address limits. The mail goes only to the test inbox.
- The workflow passes each secret only to the step that checks for it and the step that runs the
  proof. The proof step runs the installed dependencies with both secrets, so the lockfile decides
  which code can read them.
- The test inbox reads no authentication verdict. Forged mail that claims the site's sender can
  reach the proof, which then types a wrong code and fails. It cannot sign anyone in.

Roll out the proof:

1. Deploy the Worker with its `INBOX_TOKEN` secret from the `test-inbox-token` binding, as the
   Worker README says.
2. Deploy the web app that contains the exemption.
3. Set `EXOMEM_SIGN_IN_PROOF_ADDRESSES=signin-test@evermatter.ai` and `EXOMEM_SIGN_IN_PROOF_SECRET`
   from the `sign-in-proof-secret` binding, then redeploy.
4. Issue a covered invitation to the test address ("Issue an invite"). It takes one Cloud place.
5. Redeem the invitation from the email in the test inbox. Home opens.
6. Set the repository secrets `TEST_INBOX_TOKEN` and `SIGN_IN_PROOF_SECRET` from the same bindings.
7. Set the repository variable `SIGN_IN_PROOF_ENABLED` to `true`.
8. Run the workflow from "Run workflow". Every case passes.

While `SIGN_IN_PROOF_ENABLED` is not `true`, GitHub shows each run as skipped, not as passed, and
the workflow opens no issue.
Once it is, a missing secret fails the run. A failed run opens the issue "Production sign-in proof
is failing", or comments on it; a later passing run closes it.

Rotate `SIGN_IN_PROOF_SECRET`:

1. Write a new value to the BWS key of the `sign-in-proof-secret` binding.
2. Set `EXOMEM_SIGN_IN_PROOF_SECRET` from it and redeploy.
3. Set the repository secret `SIGN_IN_PROOF_SECRET` from it.
4. Run the workflow. Every case passes.

Rotate `TEST_INBOX_TOKEN`:

1. Write a new value to the BWS key of the `test-inbox-token` binding.
2. Run `npx wrangler secret put INBOX_TOKEN` in `infra/test-inbox-worker` with the new value.
3. Set the repository secret `TEST_INBOX_TOKEN` from it.
4. Run the workflow. Every case passes.

To stop the proof, set `SIGN_IN_PROOF_ENABLED` to anything but `true`, then unset either web
setting and redeploy. The exemption is off.

## Email delivery

Each Exomem email leaves a trail that an operator can read: whether the
provider accepted it, how long it waited in the queue, and what Brevo reported
afterwards. Three records make it up.

- The outbox row of each email stores Brevo's message id on acceptance, without
  the angle brackets Brevo wraps around it. Both outboxes do this:
  `exomem_email_outbox` and the magic-link `exomem_access_delivery_outbox`.
- `exomem_email_provider_events` stores one row per Brevo event for a message:
  the id, the event name and its time. It stores no address, subject, reason
  text or IP. A repeated event changes nothing. The access-delivery job deletes
  rows 30 days after receipt.
- Content-free operational events: `access.email.accepted` (with `emailKind`,
  `attempts` and `queueMs`), and `access.email.delivery_failed` and
  `access.email.cancelled` (with `emailKind` and `errorCode`). A magic link
  logs `access.magic_link.sent` and `access.magic_link.delivery_failed` the
  same way. Each canary run logs `access.start.canary_checked`; see
  "Functional health".

### Measured delivery times

Measured read-only on production on 2026-11-12. From a row's creation to
Brevo's acceptance, over 30 days: waitlist emails took a median of 185 seconds
and a 95th percentile of 268 seconds (11 emails). One covered invitation took
153 seconds. The rows waited for the minute job. From Brevo's `request` to
`delivered`, over 7 days: 0.4 to 7 seconds, with no bounces.

Immediate dispatch of request-time emails targets seconds. Treat that as a
target until the delivery report below shows it. The report is the instrument.

### Register the Brevo webhook

Do this once per Brevo account, after the release that contains the receiver.
Until it runs, the report shows delivery as unknown.

1. Make a random token of at least 32 bytes, for example with `openssl rand -base64 32`.
2. Set `BREVO_WEBHOOK_TOKEN` to that token in the web app's production environment, and redeploy.
3. Send `POST https://substratesystems.io/api/webhooks/brevo` with no token. Expect `401`. A `503` means the token is not deployed.
4. Register the webhook with the command below. It needs `BREVO_API_KEY` and `BREVO_WEBHOOK_TOKEN` in your shell.
5. Expect `201` and a body with the new webhook's `id`. Keep that `id`.
6. Send one start request from a test address you own. Wait one minute.
7. Read the delivery report. Expect `deliveryEvidence` to change from `none_received` to `received_partial_window`.

```bash
jq -n --arg token "$BREVO_WEBHOOK_TOKEN" '{type:"transactional",events:["request","delivered","deferred","softBounce","hardBounce","blocked","spam","invalid","unsubscribed"],url:"https://substratesystems.io/api/webhooks/brevo",auth:{type:"bearer",token:$token},description:"Exomem email delivery"}' | curl --fail-with-body -sS -X POST https://api.brevo.com/v3/webhooks -H "api-key: $BREVO_API_KEY" -H "content-type: application/json" -d @-
```

The receiver stores only these events: `request`, `delivered`, `deferred`,
`soft_bounce`, `hard_bounce`, `blocked`, `spam`, `invalid_email`, `error` and
`unsubscribed`. It answers `200` to every other event, such as an open or a
click, and stores nothing for it. It answers `400` to a body that is not JSON,
so Brevo discards it. It answers `5xx` only when our own storage fails, and
Brevo then retries after 10 minutes, 1 hour, 2 hours and 8 hours. To rotate the
token, set the new `BREVO_WEBHOOK_TOKEN`, redeploy, then update the webhook in
Brevo. Events that arrive in between get `401` and are lost.

### Read the delivery report

```bash
curl --fail-with-body -sS "$EXOMEM_PUBLIC_BASE_URL/api/exomem/admin/email-delivery?hours=24" -H "Authorization: Bearer $EXOMEM_ADMIN_TOKEN"
```

`hours` defaults to 24 and may be 1 to 168. The report names its window
(`window.from` to `window.to`) and its sources. For each kind of email, with
the magic link as its own kind, it gives:

- `queued`, `sent`, `failed` and `cancelled`: emails created in the window, by
  their state now. A magic link that a newer link superseded counts as failed.
- `pending` and `pendingPastDue`: emails that are unsent now, of any age, and
  the part of them that is ready and still unsent. `pendingPastDue` above zero
  for more than a few minutes means the drain is stalled.
- `queueToAccepted`: p50 and p95 from the email's first due time to Brevo's
  acceptance, with the number of emails measured. An email queued for later,
  such as a reminder, counts from its due time, so a due date days away is not
  a slow send. Rows from before the due time was recorded are not measured.
- `acceptedWithoutProviderId`: emails that Brevo accepted without a stored id.
  No Brevo event can be matched to them.
- `delivery`: counts of emails with a `delivered`, `deferred`, `softBounce`,
  `hardBounce`, `blocked`, `spam`, `invalid` or `error` event, and p50 and p95
  from acceptance to `delivered`, with the number measured.

The per-kind numbers leave out the sign-in canary's emails, which are not real
traffic. The `canary` section reports them. `canary.configured` is `false`, with
a `reason`, when `EXOMEM_HEALTH_START_CANARY_EMAIL` is unset. Otherwise
`canary.runs` lists the last 12 canary emails, newest first, with `queuedAt`,
`queueSeconds` (due to acceptance), `deliverySeconds` (acceptance to
`delivered`) and an `outcome`. A `pending` outcome means that no bound has
broken yet. A `failed` outcome carries `failure`: `not_accepted`,
`accepted_late` or `not_delivered`. `canary.bounds` gives the bounds in use.

Unknown is not zero. `delivery` is `null` while `deliveryEvidence` is
`none_received`: Brevo has never reported an event, so delivery is unknown.
`received_partial_window` means the first event arrived after the window began,
so delivery earlier in the window is unknown. A latency is `null` when no email
was measured. Brevo's `delivered` means the receiving server accepted the
message, not that a person read it.

## Account deletion

Home sends a fresh one-use email confirmation. Confirmation sets the tenant to
`deletion_pending`, revokes Exomem sessions and tokens, gates the entitlement,
and sets the cell row to `deleted`, which also revokes the tenant's OAuth
grants. The Cloud deletion finish then cancels the Paddle subscription and
scrubs the tenant in one transaction. The reconcile job retries both until they
succeed. Deletion never removes the shared `users` row or Endstate data.

A legacy Hosted tenant without a Cloud cell row stays `deletion_pending` after
confirmation, because no worker finishes it. Count such tenants before you rely
on deletion receipts:

```sql
SELECT count(*) FROM exomem_tenants AS tenant
WHERE tenant.status = 'deletion_pending'
  AND NOT EXISTS (SELECT 1 FROM exomem_cloud_cells AS cell WHERE cell.tenant_id = tenant.id);
```

Email 07 ("Your Exomem has been deleted") waits, with no deadline, until
cellctl reports every cell of the tenant deleted. A receipt that still waits
after 7 days means cellctl has not finished a deletion. To list those
receipts and the cells that hold them, run:

```sql
SELECT outbox.tenant_id, outbox.created_at AS queued_at,
       cell.cell_id, cell.desired_state, cell.observed_state,
       cell.generation, cell.observed_generation, cell.observed_at,
       cell.last_error_code
FROM exomem_email_outbox AS outbox
JOIN exomem_cloud_cells AS cell ON cell.tenant_id = outbox.tenant_id
WHERE outbox.kind = 'deleted'
  AND outbox.state = 'pending'
  AND outbox.created_at < now() - interval '7 days'
  AND (NOT exomem_cloud_cell_deletion_finished(cell) OR cell.observed_at IS NULL)
ORDER BY outbox.created_at;
```

The access-delivery job checks a waiting receipt every 5 minutes and sends it
once cellctl finishes. cellctl runs in Exomem, so investigate the cell there.
Do not edit the outbox row.

### Functional health

Public health readers certify the latest completed proof, rather than a responding process. Missing, failed, stale or unreadable proof returns HTTP 503 with `{"ok":false}`. Fresh successful proof returns HTTP 200 with `{"ok":true}`. Readers disable caching and perform no sends or writes.

| Public route              | Checked scope                                                                | Schedule                     | Default freshness |
| ------------------------- | ---------------------------------------------------------------------------- | ---------------------------- | ----------------- |
| Control `/healthz`        | PostgreSQL temporary-row write/read                                          | Each minute                  | 180 seconds       |
| Control `/healthz/email`  | A canary start accepted and delivered, and no stalled or failed queued email | Each 30 minutes              | 3,600 seconds     |
| Gateway `/healthz/canary` | One synthetic cell's mutable-page write/read                                 | Platform CronJob each minute | 180 seconds       |

The email proof starts a sign-in the way a person does, and checks that the
email arrives. Every 30 minutes it requests a start for
`EXOMEM_HEALTH_START_CANARY_EMAIL` through the same server function the start
route calls. It skips only the browser bot check, which no script can pass, and
only inside this scheduler-authenticated route: no public route reaches that
path. The canary uses its own network key, `health-canary`, so it never shares a
rate-limit bucket with a real client. The request queues one waitlist email, and
the proof sends it before the run ends. Each run:

1. Judges the newest canary email that is at least
   `EXOMEM_HEALTH_CANARY_DELIVERY_SECONDS` old, which is normally the previous
   run's. Brevo must have accepted it within `EXOMEM_HEALTH_CANARY_QUEUE_SECONDS`
   (default 60) after its due time, and must have reported it `delivered` within
   `EXOMEM_HEALTH_CANARY_DELIVERY_SECONDS` (default 600) after accepting it. A
   `delivered` event that never arrives fails the proof, so a stopped Brevo
   webhook fails it too. Judging only emails whose bound has run out means that
   a scheduler retry, seconds after a run, reaches the same verdict instead of
   judging the email that the first attempt just sent.
2. Sends a new canary, and takes the result from this run's own start. The
   start must queue a waitlist email that Brevo accepts with a message id in
   the same run. If the same fixed 15-minute window already queued its reply,
   the start queues nothing new, and the run reads that email: it passes only
   when Brevo accepted it with a message id. Nothing is inferred from an
   earlier email's age.
3. Reads real traffic, as the next paragraph says.

A run with no canary email that old, such as the first, passes on its own
acceptance.

Every database transaction and statement that the run makes, including the
owner lookup that the start request makes first, ends a wait for a lock after
2 seconds and a statement after 3 seconds. Real start requests set no limits.
The run stops its own work at 10 seconds and opens no new transaction after
that. A wait for a free database connection ends at the deadline too, and a
connection that arrives later goes back to the pool unused. The run waits up to
4 seconds for the transaction in flight to end, then saves a failed proof, so it
ends inside the scheduler's 20 seconds with no canary transaction left open. A
held lock, such as the Cloud capacity lock or a lock on the tenants table, or a
pool with no free connection, therefore fails the proof with `CANARY_TIMED_OUT`
instead of hanging the run.

Each run logs one `access.start.canary_checked` event. `queueMs` is this run's
canary, from due time to acceptance. `deliveryMs` is the previous canary, from
acceptance to `delivered`; it is absent while that is unknown. On failure,
`errorCode` is one of the following. The event holds no address.

- `CANARY_NOT_CONFIGURED`: the address is unset or not an email address.
- `CANARY_ADDRESS_HAS_ACCOUNT`: the address owns an account, and the start
  queued a real sign-in email. Change the address.
- `CANARY_ADDRESS_HAS_INVITATION`: the address holds an open operator
  invitation. Revoke it or change the address.
- `CANARY_NOT_QUEUED`: a rate limit refused the start, so it queued nothing.
- `CANARY_START_FAILED`: the start threw. Read the `access.start.failed` event.
- `CANARY_TIMED_OUT`: the run hit its 10-second deadline, or a lock or
  statement wait hit its limit.
- `CANARY_NOT_ACCEPTED`, `CANARY_ACCEPTED_LATE` and `CANARY_NOT_DELIVERED`:
  Brevo did not accept this run's canary, or the email of this window that a
  repeated start found, or the judged canary broke its bound.
- `EMAIL_DELIVERY_UNAVAILABLE`: real traffic stalled.
- `INTERNAL_ERROR`: another failure.

The canary address must have no Exomem account, because an address that has one
gets a real sign-in email every 30 minutes. It must also be an address that the
mail host accepts and drops: an unlisted address on our own domain, such as a
catch-all rule that discards. An address that bounces never reports `delivered`
and fails the proof. The canary takes a waitlist place for that one address and
never a Cloud place: the shared start path always queues the address on the
waitlist, whoever asks and in any admission mode, and never issues it a start
link. It is also left out of waitlist promotion and out of the check for people
waiting. Its emails are not in the delivery report's per-kind
numbers; the report's `canary` section lists them.

Brevo's free plan allows 300 emails a day across all mail. The canary sends 48 a
day, one every 30 minutes, which leaves 252 for real mail. Do not slow the
schedule: email freshness cannot exceed one hour, and a run every hour leaves
no room for a late one. `EXOMEM_HEALTH_EMAIL_RECIPIENT` is retired. Nothing
reads it, so remove it from the production environment.

The email proof also reads real traffic in both outboxes. It fails when an
email is ready but unsent more than `EXOMEM_HEALTH_EMAIL_OVERDUE_SECONDS`
(default 300) after its due time, or when an email failed in the last hour for
a reason other than the provider refusing it. A cancelled email never fails the
proof, and neither does a refusal, which is a bad request and not an outage.
A sign-in email whose code was replaced by a newer one, or could no longer be
used, does not fail the proof either; any other sign-in email failure does.
The monthly What's new digest waits behind all other mail for hours by design,
and past its month it expires unsent. So a digest fails the proof only after it
has been ready for 24 hours, an expired digest never does, and any other digest
failure does.
The proof runs every 30 minutes, so a stall raises the alert between 5 and 35
minutes after it starts; for a digest, between 24 hours and 24.5 hours. An email in retry backoff counts only when its next
attempt is overdue, or when it fails for good. The value must be a positive
whole number of seconds. The delivery report, in "Email delivery" above, shows
the detail.

These checks do not certify inbox placement at other mail providers, OAuth issuance, semantic recall or every customer cell. Functional failure does not gate admission or restart pods. Direct gateway `/healthz` and `/readyz` retain their pod probe semantics.

The public gateway ingress must allow GET only and rewrite `/healthz` to `/healthz/canary`. Pod probes bypass that rewrite. Until the rewrite and first proof exist, public memory status stays unavailable.

Freshness uses `EXOMEM_HEALTH_CONTROL_FRESHNESS_SECONDS`, `EXOMEM_HEALTH_EMAIL_FRESHNESS_SECONDS` and `EXOMEM_HEALTH_MEMORY_FRESHNESS_SECONDS`. Each value must be a positive integer. Email freshness cannot exceed one hour.

The protected control and email routes are `/api/cron/exomem-health-control` and `/api/cron/exomem-health-email`. Both use the existing dedicated scheduler bearer. Email requires `EXOMEM_HEALTH_START_CANARY_EMAIL`, an address with no account that the mail host accepts and drops.

The gateway image includes `gateway/memory-health-runner.cjs`. Its one-shot CronJob requires these values:

| Variable                             | Meaning                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                       | Dedicated runner role's proof database connection                                                  |
| `EXOMEM_HEALTH_MEMORY_MCP_URL`       | Only the dedicated synthetic cell's MCP endpoint                                                   |
| `EXOMEM_HEALTH_MEMORY_BEARER`        | Only that cell's bearer; never the shared signing key                                              |
| `EXOMEM_HEALTH_MEMORY_PAGE`          | One mutable synthetic page with a unique `exomem_id`                                               |
| `EXOMEM_HEALTH_MEMORY_BODY_TEMPLATE` | A valid page body containing `{{nonce}}`; its semantic vocabulary follows the cell's configuration |
| `EXOMEM_HEALTH_MEMORY_TIMEOUT_MS`    | Total MCP budget; default 15,000, valid range 100–20,000                                           |

The runner validates `replace_body`, reuses its transition proof, commits the same body and reads the page. It compares the returned body with the fresh nonce body. It records one final proof per attempt and exits nonzero on failure. Proof storage contains only the component, run identity, start time, check time and success.

Migration0070 creates `exomem_record_memory_health_proof(uuid, timestamptz, timestamptz, boolean)`. It writes only the memory component, uses a fixed schema-qualified table, validates timestamps and cannot replace a newer attempt. The migration revokes public execution.

The deployment owner provisions roles and grants through the normal platform release. The runner role gets CONNECT on the database, USAGE on the application schema and EXECUTE on that exact function. It gets no proof table grant. The public gateway reader gets SELECT on `exomem_health_proofs` and no execution grant on the function. The existing control writer retains its ordinary application authority.

The platform packet must provide the runner's synthetic-only network allowance, minute schedule and command. It must synchronize the two HTTP jobs from `ops/exomem-hosted-schedules.json`. An actual scheduled proof remains a separate rollout check; source verification does not certify deployed health.

### Manual storage additions

Owners can add storage from Home when `EXOMEM_CLOUD_STORAGE_ENABLED=true`.
The default is off. `EXOMEM_PADDLE_STORAGE_PRICE_ID` identifies the recurring storage price in the configured Paddle environment.
The price's structured `custom_data.exomem_storage_bytes` gives bytes per unit.
Its `custom_data.exomem_storage_packs` array gives the offered quantities. Paddle supplies quantity limits, prices and tax.

1. Apply migration 0071 through the normal web deployment, to create paid operations and capacity fields.
2. Deploy the companion controller observation change, to report the bound claim's actual capacity.
3. Check the price metadata and controller receipts, to confirm that the environment supports the purchase.
4. Enable the feature through the normal release process, to expose the storage panel on Home.

The panel previews the immediate charge and recurring total before one confirmation.
A declined card uses the subscription's payment-method form. The owner then checks and confirms a fresh price.
An unknown provider result stays pending. Reopening the panel checks the existing operation; it does not repeat the charge.
Paid storage becomes complete only after the original claim reports sufficient capacity for the requested generation.
The desired-size change also changes the rendered cell template and restarts its serving pod during reconciliation.
Include that brief interruption in the controller rollout and feature-enablement window.

The application preserves paid allowance through later subscription events.
This flow does not buy storage automatically, reduce a volume or remove an add-on.
Those actions remain outside this capability.

## Gateway slots

One gateway process serves a limited number of calls at once. A customer has
eight slots, and each of their apps has four. A call that finds no free slot
waits. Ten seconds after it arrived, a call without a slot receives `429
RATE_LIMITED` with `Retry-After: 1` and a `message`, which says that the call did
not run and can be sent again. A `429` without a `message` is a rate limit.
Import recipient requests have three seconds for their whole answer.

A freed slot goes to the waiting customer with the fewest running calls. Two
customers with eight long calls each can still fill the default of 16. Others are
then refused after the wait.

The server has 64 places for requests whose customer it does not know yet. A
request gives its place back when it has a slot or starts to wait for one. When
its caller leaves, it keeps the place until its login lookup has ended. The server
answers `503` with `Retry-After: 1` when no place is free, and during a drain. A
`503` with no body and no `Retry-After` is for a request that waited behind an
earlier reply on its connection, or for an error in the gateway.

After the 25 seconds of a drain, the gateway closes every connection, also of
calls that wait or run. The limits hold in each process. During a release two
processes run side by side for a moment, and each has its own slots and counts.

To see whether and why calls were refused, read the readiness answer. No public
route leads to it, so forward a local port to the gateway:

```bash
kubectl -n <namespace> port-forward deploy/exomem-cloud-gateway 8080:8080
curl -s http://127.0.0.1:8080/readyz
```

`calls` in the answer has these counts since the time in `since`. A restart
starts them again.

- `refused.app` and `refused.tenant`: the app's four or the customer's eight
  slots stayed taken.
- `refused.pool`: the slots of the whole process stayed taken.
- `refused.tenant_waiting`: eight calls of the customer already waited.
- `refused.process_waiting`: 32 calls of the process already waited.
- `refused.places`: the server had no free place.
- `waited`: how many calls waited for a slot, answered or not.
- `started_after_wait`: how many of them then got a slot.

The counts leave out ticket downloads, upload sessions, the gateway hold and the
`503` answers of a drain.

`EXOMEM_GATEWAY_MAX_INFLIGHT` sets the number of slots per process, from 16 to 64.
The default is 16. Any other value stops the gateway at start. Raise it when
`pool` grows. Eight times the number of customer servers leaves slots for every
customer, for up to eight servers. When `places` grows, look for slow login lookups: this
setting does not change the places. At 64, the gateway keeps at most 64 bodies of
running calls in memory, and those of the waiting and held calls, which
`EXOMEM_CLOUD_HOLD_MAX` bounds together. Each is at most 1 MiB. Watch its memory
after the change. The platform chart does not render this variable yet, so the change starts there. To undo it, remove the
variable.

Known gap: an MCP reply that its client does not read keeps its slot until the
connection closes. Eight of them take all of a customer's slots. The gateway does
not check for unsent bytes yet.

## The gateway hold

When a cell refuses connections, for example during its upgrade, the gateway
holds a request and retries the same cell. It retries every
`EXOMEM_CLOUD_HOLD_INTERVAL_MS` plus up to `EXOMEM_CLOUD_HOLD_JITTER_MS`, until
`EXOMEM_CLOUD_HOLD_BUDGET_SECONDS` runs out. Then it answers `503
CELL_NOT_READY` with `Retry-After: EXOMEM_CLOUD_HOLD_RETRY_AFTER_SECONDS`.

- The gateway holds only a request whose body fits the 1 MiB prepared-body cap.
  A larger body streams to the cell and is never held.
- The gateway retries only when no connection opened. It never sends a request
  again after the cell could read it.
- A held request counts against `EXOMEM_CLOUD_HOLD_MAX` and
  `EXOMEM_CLOUD_HOLD_MAX_PER_TENANT`, not against the in-flight caps. When the
  cell accepts, the request waits for a free slot and keeps its place among the
  held requests until it has one. Its waits before and after the hold last ten
  seconds together at most (see "Gateway slots").
- `EXOMEM_CLOUD_CONNECT_TIMEOUT_MS` bounds each connection attempt to a cell.
- A cell that sends no response headers within
  `EXOMEM_CLOUD_UPSTREAM_TIMEOUT_SECONDS` gets `504 CELL_TIMEOUT`.
- A response that sends no bytes for `EXOMEM_CLOUD_UPSTREAM_IDLE_SECONDS` is
  closed. Keep this value above the longest tool call.

To turn the hold off, set `EXOMEM_CLOUD_HOLD_BUDGET_SECONDS` to `0`. The
gateway then answers a refused connection with `503 CELL_NOT_READY` at once.

## Service notices

An operator declares planned maintenance or a known incident with one command.
Substrate does nothing by itself: no notice exists until you declare one. A
declared notice does four things.

- It emails the owner of each covered Exomem, once.
- It adds the header `x-exomem-service-notice` to each MCP request that goes to
  a covered cell, so the person's assistant can tell them.
- It lists the notice on the public status page.
- It ends when maintenance ends, when you cancel it, or when you resolve it.

### When to declare

- Declare maintenance for planned work that stops or slows Exomem Cloud, such
  as a cell release or a storage move. Declare it at least two days ahead.
  Substrate emails owners 48 hours before the start unless you set
  `--announce-from`.
- Declare an incident when you know of a problem that owners can feel. Resolve
  it when it is over.
- Declare nothing for a fault that nobody can feel.

### Write the summary

The summary is one line of plain text, at most 280 characters. The email, the
assistant's sentence and the status issue title all use it. The assistant's text
is capped at 400 characters in all, so a summary over about 200 characters is
shortened there. The email and the issue title keep it whole.

1. Say what is affected, in the owner's terms, and what still works.
2. Say only what you know. Name no cause you have not confirmed and promise no time.
3. Name no person, tenant or cell.

Example: "Saving is slow. Recall works, and nothing is lost."

### Declare maintenance

Set `EXOMEM_PUBLIC_BASE_URL` and `EXOMEM_ADMIN_TOKEN` in your shell. Sign in to
`gh` with an account that can write to the status repository.

1. Run `gh auth status`. Expect your account and no error.
2. To cover the whole fleet, run the command below. Add `--cell <cell-id>` once per cell to cover only some.
   ```bash
   npx tsx scripts/exomem-service-notice.ts create maintenance --summary "Saving may pause for a few minutes while we move storage." --starts 2026-12-01T02:00:00Z --ends 2026-12-01T02:30:00Z --line website-and-sign-in
   ```
3. Read the owner count and the assistant's sentence. Type `y` to confirm.
4. Expect `Created maintenance notice <id> (scheduled).` and the URL of the status issue.

To see the owner count and the sentence without creating anything, use `preview`
in place of `create`. `--line` names the status lines that the issue lists as
expected to be down. `--no-mirror` skips the status page.

### Declare an incident

1. Run the command below. `--line` is the slug of the affected status line, as the status site shows it.
   ```bash
   npx tsx scripts/exomem-service-notice.ts create incident --summary "Saving is slow. Recall works, and nothing is lost." --line website-and-sign-in
   ```
2. Read the owner count and the sentence. Type `y` to confirm.
3. When the problem is over, run the command below with the notice id from `list`.
   ```bash
   npx tsx scripts/exomem-service-notice.ts resolve <notice-id> --account "Storage was slow for 40 minutes after a disk filled; we cleared it."
   ```
4. Expect `Resolved notice <id>.` and `Closed status issue`. Covered owners get one email that says the problem is resolved.
   The status monitor can close an incident issue itself when its check recovers. The command then
   prints `was already closed; added the comment to it` and still exits 0.

### Fix a wrong notice

- To correct a wrong time or wrong cells, cancel the notice and declare a new one.
  Run `npx tsx scripts/exomem-service-notice.ts cancel <notice-id>`.
- A cancelled or started maintenance sends no further emails. An email that has
  already gone cannot be recalled. Tell owners on the status page.
- `npx tsx scripts/exomem-service-notice.ts list` shows each notice, its state and its id.

### What each person sees

- An owner gets one email for maintenance and one when an incident is resolved.
  The email states the times in the owner's time zone, your summary and the
  status page address. The delivery job sends 20 emails a minute, so declare
  early for a large fleet: a maintenance email not sent by the start is dropped.
  An incident email goes only to owners whose cell existed when you resolved the
  incident, so a cell created later gets none.
- A person's assistant gets an instruction to tell the person once in the
  conversation, with the times in UTC, your summary and the status page address.
  A cell shows it only after the Exomem cell release that reads the header;
  older cells ignore it.
- Substrate sets the header and refuses a caller's own `x-exomem-` header.
  A gateway instance keeps its copy of the notices for 30 seconds. The first
  request after that waits for one refresh, at most 1 second, and carries the
  result, so a request never carries a notice that changed more than 30 seconds
  ago. An instance with no traffic asks the database nothing.
- The status page shows maintenance under scheduled maintenance, with its start
  and end, and an incident under its status line.

### Configuration and grants

- `EXOMEM_STATUS_REPO` names the status repository for the script. Default
  `substrate-systems/evermatter-status`.
- `exomem_gateway` has `SELECT` on `exomem_service_notices` and
  `exomem_service_notice_cells`, applied by `scripts/exomem-cloud-grants.sql`
  after each migration run.
- If the gateway logs `exomem_cloud_gateway_service_notices_unavailable`, it
  sends no notice and serves every request as before. It tries again once every
  30 seconds, and requests carry no notice until a lookup works. Check the grants
  and the database connection.

## Monthly What's new email

Once a month each owner whose setting is on gets one email of the month's
most noticeable changes, only those that their cell already runs. The daily
route `/api/cron/whats-new-digest` builds the previous month; the operator
approves it on `/exomem/operator/whats-new`; the per-minute delivery job
(`/api/cron/exomem-access-delivery`) then queues the owners, 200 a tick, and the
outbox sends each digest after every other queued email. The job keeps the
digests waiting in the outbox plus those sent in the last 24 hours at or below
`EXOMEM_WHATS_NEW_DAILY_LIMIT`, so no 24 hours send more than the limit, even
after an outage or retries. A month queues at most the limit times the days
from its first page to the end of the month after it; the owners left then get
no digest. Owners are queued in the same order every month, so that overflow
always falls on the same owners: raise the limit, with the provider plan,
before a month's recipients reach it.

Before the first month sends:

1. Set `EXOMEM_WHATS_NEW_FIRST_MONTH` to a month whose every release carries its
   notes file. Evermatter attaches the file to each release, and its release runs
   heal every release published since the start of the previous UTC month, so any
   month from November 2026 qualifies. A month whose release lacks the file waits
   and names that release.
2. Set `EXOMEM_WHATS_NEW_GITHUB_TOKEN` from the `whats-new-github-releases`
   binding in `contracts/bws-exomem-production-v1.json`. Create it as a
   fine-grained token with "Public repositories" as its repository access.
3. Set `EXOMEM_WHATS_NEW_OPENROUTER_API_KEY` to a key of its own with a small
   credit limit, and `EXOMEM_WHATS_NEW_MODEL` to a low-cost, non-reasoning model.
   Optionally set `EXOMEM_WHATS_NEW_PROVIDER`.
4. Set `EXOMEM_WHATS_NEW_UNSUBSCRIBE_KEY`.
5. Read the provider's daily allowance and the canary's daily share in
   "Functional health".
6. Read the delivery report ("Read the delivery report") with `hours=24` on
   several busy days. Add each day's per-kind `queued` numbers, except
   `whats_new_digest`: that is the day's other mail.
7. Set `EXOMEM_WHATS_NEW_DAILY_LIMIT` to at most the allowance, less the
   canary's share, less the busiest day's other mail.
8. Open `/exomem/operator/whats-new` and check that its Setup rows name no
   setting as not set or malformed. Expected result: every Setup row shows a
   value, and "Daily limit" shows the number you set.

To rotate the unsubscribe key:

1. Generate a new key as the control-plane key is generated.
2. In Vercel, set the new value as `EXOMEM_WHATS_NEW_UNSUBSCRIBE_KEY` and the old value as `EXOMEM_WHATS_NEW_UNSUBSCRIBE_KEY_PREVIOUS`, then redeploy.
3. Open a recent digest's unsubscribe link and check that the page accepts it.
4. Remove `EXOMEM_WHATS_NEW_UNSUBSCRIBE_KEY_PREVIOUS` only when no owner needs the links of older emails; they carry no expiry.

Only the current key signs a new link. Both keys verify while the previous one is set. A previous key that is malformed is ignored when links are checked, as the other `_PREVIOUS` keys are, so links signed with the current key keep working. The approval page names it, and an approved month queues nothing until the key is fixed or removed. Expected result: an old link and a new link both turn the setting off.

Each owner has a "Monthly update email" setting on Home. It is off for every
owner who existed before the email shipped, and Home invites each of them once.
It starts on for a new owner whose signup showed the switch and left it on; a signup request that states no choice starts it off. Every digest carries
a one-click unsubscribe (`List-Unsubscribe` and `List-Unsubscribe-Post`). A POST
to its address turns the setting off; a GET changes nothing.

The operator can stop a month that is ready to queue or queued with "Stop sending this month" on the page. The month becomes skipped, the delivery job queues no more of it, and a digest still waiting in the outbox is cancelled when it would send. A digest that Brevo already accepted cannot be recalled. With the operator's switch on, a built month waits 24 hours as "ready, sends after <time>" before anything queues, so the stop window opens before the first digest.

The daily route stops calling GitHub and the model before its 60-second function limit (the Vercel Hobby ceiling) and leaves the month waiting; the next daily run resumes from the month's record. A month that waits is visible on the page with its last check time.

Before the first real send, read the received test message's headers: its `DKIM-Signature` `h=` list must cover `List-Unsubscribe` and `List-Unsubscribe-Post`, and the message must carry one `List-Unsubscribe` header, not a second one from Brevo. RFC 8058 needs both, or a mailbox provider ignores the one-click.

To turn the setting on for one existing owner who asked for the email, POST the
owner's tenant id with the admin token. The owner's row keeps when it happened
and the operator principal's digest, and the log shows `operator.control` and
`whats_new_digest.owner_turned_on` for the request. The action turns the setting
on whatever the owner did before. Its answer carries `earlierUnsubscribedAt`, the
time an owner unsubscribed or turned it off, and `earlierDismissedInvitation`,
true for an owner who dismissed Home's invitation. Read them before you act: an
owner who said no earlier may not have meant to ask now. A signup that left the
switch off is not recorded, so the answer cannot report it:

```bash
curl -sS -X POST https://substratesystems.io/api/exomem/admin/monthly-update-email \
  -H "authorization: Bearer $EXOMEM_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"tenantId":"<tenant id>"}'
```

## Cloud releases

`PUT /api/exomem/admin/cloud-release` is the only writer of `cell_image`. Each
digest that becomes `cell_image` is recorded once in the image history, with
its release tag. A digest that is new to the history needs its `release`, a
`vMAJOR.MINOR.PATCH` tag.

The admin token may set any digest, clear a rollout pause and set one cell's
image. The deploy token, `EXOMEM_DEPLOY_TOKEN`, may only do these two things:

- read `GET /api/exomem/admin/cloud-release/rollout`;
- send `PUT /api/exomem/admin/cloud-release` with exactly `cellImage` and
  `release`.

| Answer                            | Meaning                                                                                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `409 CELL_IMAGE_SEEN`             | The deploy token sent a digest that was `cell_image` before. Nothing changed.                                                                                          |
| `409 CELL_RELEASE_OLDER`          | The deploy token sent a release older than the current `cell_image`'s release. Nothing changed.                                                                        |
| `403 OPERATOR_SCOPE_DENIED`       | The deploy token sent a field other than `cellImage` and `release`, or left one out. Nothing changed.                                                                  |
| `401` on the full `GET`           | The full view names every cell and tenant, so only the admin token reads it.                                                                                           |
| `500 CLOUD_CONFIGURATION_INVALID` | A Cloud setting is missing or malformed, such as an image repository with a tag or capitals. The `operator.control` log event's `variables` names it. Nothing changed. |

The rollout view holds no cell ID and no tenant ID, and its size does not grow
with the fleet. It returns `cell_image` and its `release`, `paused` and
`error_code`, and `canary_on_target`. The canary is the cell with the lowest
rollout priority; `canary_on_target` is true when that cell reports its target
image and is Ready. The `cells` counts give running and read-only cells on and
behind their target, cells under a hold, and `pinned_off_fleet`: running or
read-only cells whose pinned `desired_image` differs from `cell_image`.

### Seed the image history

Run the seed when Substrate first ships the image history, and again just
before you set `EXOMEM_DEPLOY_TOKEN`. The seed only adds rows, so a second run
changes nothing. It records every published release's cell image with its tag,
and every image that the Cloud tables name without a tag.

The script reads `DATABASE_URL`, `EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY` and
`EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY_PREVIOUS`. Load them into the shell for this
run only. Step 1 finds each release's image under the current repository first,
then under the previous one, because releases cut before the move were not
republished.

1. Build the release list from the published releases and their Cloud image digests:

   ```bash
   gh release list -R substrate-systems/evermatter --limit 1000 --json tagName --jq '.[].tagName' | while read -r tag; do for repo in "$EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY" "$EXOMEM_CLOUD_CELL_IMAGE_REPOSITORY_PREVIOUS"; do digest=$(docker buildx imagetools inspect "$repo:${tag#v}-cloud" --format '{{json .Manifest}}' 2>/dev/null | jq -r .digest) && [ -n "$digest" ] && [ "$digest" != null ] && printf '{"release":"%s","image":"%s@%s"}\n' "$tag" "$repo" "$digest" && break; done; done | jq -s . > releases.json
   ```

2. Run `npx tsx scripts/seed-cloud-image-history.ts --releases releases.json` for a dry run. It prints counts only.
3. Check that `releases` equals the number of releases that published a Cloud image.
4. Run `npx tsx scripts/seed-cloud-image-history.ts --releases releases.json --commit`.
5. Read the rollout view with the admin token, and check that `release` names the live release.
6. Delete `releases.json`.

Expected result: a second dry run prints `added_from_releases=0 added_from_live=0`.

## Cell storage deletion

When Substrate deletes a cell it signs a deletion grant and stores it on the
cell's row. cellctl relays the grant to the Exomem executors, which purge the
cell's backups and media after the grant's `purge_after`, seven days after the
grant's `iat`. The database refuses any change to a deleted cell's desired
state, so a grant never loses its cell. `deletion_stopped_at` records when
cellctl's report that the cell is deleted first lands.

### The deletion-set endpoint

`GET /api/exomem/cell-deletions/<key-watcher capability>` returns every cell
deleted with a grant, each with `iat`, `purge_after` and `stopped_at`. It
accepts only the key-watcher receiver capability; every other caller gets the
alerts route's 404. Give the watcher the secret
`KEY_WATCHER_DELETIONS_URL` as
`https://<origin>/api/exomem/cell-deletions/<key-watcher capability>`, the same
capability whose digest sits in `EXOMEM_KEY_WATCHER_ALERT_TOKEN_SHA256`.

### Backfill deletion grants

Cells deleted before `EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY` went live carry
no grant, so nothing purges them. The backfill signs each missing grant, each
in its own transaction, and starts a full seven-day grace. Run it only at the
Exomem rollout's step 10, after the rehearsal, with operator approval.

The script reads `DATABASE_URL` for the production connection and
`EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY` for the signing key. Load both into
the shell for that run only, and never write either to a file.

1. Confirm `EXOMEM_CLOUD_DELETION_GRANT_SIGNING_KEY` is live in production.
2. Run `npx tsx scripts/backfill-cell-deletion-grants.ts` for a dry run. It prints `missing` and `signed` counts only.
3. Check the `missing` count against the deleted cells you expect.
4. If the count matches, run `npx tsx scripts/backfill-cell-deletion-grants.ts --commit` to sign and store the grants.
5. Query the deletion-set endpoint and confirm every deleted cell appears with its `purge_after`.

Expected result: `signed` equals `missing`, and the deletion set lists every
deleted cell with a `purge_after` seven days after its grant's `iat`.

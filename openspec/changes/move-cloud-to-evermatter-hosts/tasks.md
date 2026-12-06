# Tasks

## 1. Accepted-resource set (inert until configured)

- [x] 1.1 Add the accepted-resource setting with `EXOMEM_CLOUD_MCP_URL` as fallback, in `cloud-config.ts`.
- [x] 1.2 Replace the exact-equality resource checks with set membership at every call site.
- [x] 1.3 Make the protected-resource metadata, the 401 challenge, the gateway-signed JWT issuer and the upload URL follow the request's resource.
- [x] 1.4 Accept any listed `resource` at authorize and token; keep a refresh on its family's resource.
- [x] 1.5 Test a token for each listed resource and for an unlisted one; test a refresh with the old resource.

## 2. Public pages on evermatter.ai

- [x] 2.1 Serve the public product pages on `evermatter.ai` and redirect their old paths with a 308; leave the OAuth API routes unchanged.
- [x] 2.3 Serve the app pages on the `EXOMEM_PUBLIC_BASE_URL` origin and redirect them there from the other host with a 307.
- [x] 2.2 Move canonicals, the sitemap, structured data and the email wordmark link to `evermatter.ai`.
- [x] 2.4 Serve the app pages at the root of `evermatter.ai` once it is the app origin, redirect their `/exomem/` addresses there (a 308 on the product host, a 307 from the company host), and build every outgoing app link in that form.
- [x] 2.5 Keep checkout and OAuth discovery working through the switch: a resumed checkout accepts Home under either app origin, and each app host's authorization-server metadata names its own issuer.
- [x] 2.6 Accept a start-form Turnstile token made on any app host, and refuse one made on any other host.
- [x] 2.7 Name each MCP host's own issuer in the gateway's protected-resource metadata, make the gateway's startup check refuse an MCP host under no app origin, and link Home in tool replies on the product site.

## 3. Email

- [x] 3.1 Operator grant: authenticate `evermatter.ai` with the mail provider (DKIM, SPF, DMARC). Brevo reports the domain verified and authenticated (2026-11-24); DMARC is published; mail aligns through DKIM, and the apex SPF is the one Email Routing publishes.
- [x] 3.2 Send Cloud email as Evermatter from the new address. Done 2026-12-05: every Cloud email goes out from the `evermatter.ai` sender that `EXOMEM_SENDER` names, and a real sign-in email reached a Gmail inbox.

## 4. Rollout (operator grant for each live step)

- [x] 4.1 Add DNS, TLS and ingress for `mcp.evermatter.ai`. Live 2026-11-27 through platform chart revision 118 (16:13Z); TLS on both MCP hosts verified at 16:16Z.
- [x] 4.6 Add `evermatter.ai` and `www.evermatter.ai` to the website project. Live since 2026-11-25.
- [x] 4.7 Set `EVERMATTER_SITE_ORIGIN` to `https://evermatter.ai` on the web app (migration step 5). Live: `https://substratesystems.io/exomem/docs` returns a 308 to `https://evermatter.ai/docs`.
- [x] 4.2 Configure the accepted-resource set on the web app and the gateway together. Live 2026-11-27: `EXOMEM_CLOUD_MCP_URLS` lists the old URL, then the new one, on the web app (redeployed 12:45Z) and on the gateway (chart revision 118, 16:13Z). Putting the new URL first is task 4.9.
- [x] 4.3 Prove an existing connection at the old host and a new connection at the new host; record both. Infrastructure half done 2026-11-27 16:16Z: both MCP hosts serve TLS, their own protected-resource metadata and the 401 challenge. Done 2026-12-06: a new signed-in connection on `mcp.evermatter.ai` works, and a connection made before the switch keeps working at the old host.
- [x] 4.8 Operator grant: deploy each MCP host's own issuer (task 2.7, migration steps 6 and 7). This task precedes any client release, setup offer or service notice that points clients at `https://mcp.evermatter.ai/mcp`, including the Cloud plugin's address change (Release C2). Product change `rename-agent-surfaces-to-evermatter` task 3.4 takes the same gate in open PR substrate-systems/evermatter#3346; until that PR merges, the owner of task 3.4 holds this order. Precondition for merging this change: substrate-systems/evermatter#3354 has shipped in a platform release, so that any roll of a gateway image built after the merge, a hotfix included, can set `cloudGateway.siteOrigin` in the same roll; the first such image roll is step 5, after steps 2 and 4. Every such image refuses to start on a chart without `EVERMATTER_SITE_ORIGIN` on the gateway. Step 3 may run before the merge: the live image never reads the setting. Done 2026-11-30: step 6 reads `https://evermatter.ai/api/exomem/oauth` on `mcp.evermatter.ai` and `https://substratesystems.io/api/exomem/oauth` on `exomem.substratesystems.io`, and each issuer's metadata names itself.
  1. Deploy the web app with tasks 2.5 to 2.7.
  2. Fetch `https://evermatter.ai/.well-known/oauth-authorization-server/api/exomem/oauth`. Its issuer is `https://evermatter.ai/api/exomem/oauth`.
  3. Precondition: product repository PR substrate-systems/evermatter#3354, which adds `cloudGateway.siteOrigin` and renders `EVERMATTER_SITE_ORIGIN` only when it is set, has merged and shipped in a platform release. Roll the platform chart with the current gateway image and `cloudGateway.siteOrigin` set to `https://evermatter.ai`. Confirm that it equals the web app's `EVERMATTER_SITE_ORIGIN`. The live image never reads it, so nothing changes.
  4. Count the token families whose resource is `https://mcp.evermatter.ai/mcp`, a read of the control database under the operator's production grant. The count is 0. If it is not, those connections sign in once after step 5, and the service notice (4.5) says so.
  5. Roll the chart again with only the new gateway image, built from step 1's commit or a later one. The rollout completes. If the startup check throws, RollingUpdate keeps the old pods serving and the rollout stalls; roll back this roll alone.
  6. Fetch the protected-resource metadata on each MCP host, then the authorization-server metadata under each issuer it names. `exomem.substratesystems.io` names `https://substratesystems.io/api/exomem/oauth`, `mcp.evermatter.ai` names `https://evermatter.ai/api/exomem/oauth`, and each issuer's metadata names that same issuer.
- [ ] 4.9 Operator grant: offer the new host first, after 4.8 step 6 and never before it (migration step 3).
  1. Set the web app's `EXOMEM_CLOUD_MCP_URLS` to the new URL first, then the old URL, and redeploy the web app. The setup page then offers `https://mcp.evermatter.ai/mcp`, and a new connection gets it. Done 2026-12-05.
  2. Open: the gateway half needs a chart change that orders the accepted list, designed when 4.9 comes. The chart always lists `hostname` first, and swapping `hostname` and `additionalHostnames` also changes `EXOMEM_CLOUD_MCP_URL`, the control hostname and the ingress hostname. Until then the gateway keeps the old URL first, which decides only the resource that its metadata names on a host outside the list.
- [ ] 4.4 Operator grant: move sign-in on the web app only (migration step 8). The switch is its own deploy after the web deploy of tasks 2.5 and 2.6, so Vercel Instant Rollback lands on a build that carries them. The gateway keeps `EXOMEM_PUBLIC_BASE_URL` on `https://substratesystems.io`. Every prerequisite holds before the switch: TLS on `evermatter.ai` (4.6), `EVERMATTER_SITE_ORIGIN` on the web app (4.7), tasks 2.5 and 2.6 deployed, and steps 1 to 3 below done. Start them now and in parallel: none needs a deploy. The default payment link is task 4.10, not a prerequisite of the switch. The switch does not wait for 3.2, 4.3, 4.8 or 4.9.
  1. Add `evermatter.ai` to the Turnstile widget's hostnames, and confirm that Cloudflare lists it. Status not recorded here.
  2. Request `evermatter.ai` as a checkout domain in Paddle, live and sandbox. Wait until Paddle reports both approved; live approval is a review that can take days. Status not recorded here. Step 8 waits for the live approval.
  3. Through the production sender, send the sign-in email with an `evermatter.ai` link to a Gmail, an Outlook.com and an iCloud mailbox (design step 8). Each arrives in the inbox. Partly recorded: task 3.2 records a real sign-in email in a Gmail inbox on 2026-12-05. The Outlook.com and iCloud mailboxes are not recorded here.
  4. Set the web app's `EXOMEM_PUBLIC_BASE_URL` to `https://evermatter.ai` and redeploy the web app. Not recorded as its own step. Steps 5 to 7 opened sign-in and consent on `evermatter.ai` on 2026-12-06, which needs this setting.
  5. Request one real magic link. It opens sign-in on `evermatter.ai`. Done 2026-12-06.
  6. With a connection made before the switch, refresh through its stored token endpoint on `substratesystems.io`, then discover afresh from its MCP URL. The refresh succeeds, and the discovered issuer is `https://substratesystems.io/api/exomem/oauth`. Done 2026-12-06.
  7. Connect a new client. Consent completes on `evermatter.ai`, and the client calls the MCP URL with its token. Done 2026-12-06.
  8. With a test owner awaiting checkout, open checkout on `https://evermatter.ai/home` in live mode. Close it unpaid when Paddle shows the payment form, then delete the test account, which cancels the transaction.
- [ ] 4.10 Operator: point the account-level default payment link at the company's product-neutral checkout page, `https://substratesystems.io/checkout`, once that page is live (separate PR). The account sells more than one product, so the fallback names no single product. Evermatter passes its own checkout URL on every transaction, so the default payment link plays no part in moving sign-in and this task waits only for the page.
- [x] 4.5 Tell connected users through the service notices. Precondition: 4.8 step 6. A notice that points clients at `https://mcp.evermatter.ai/mcp` goes out only after it, and it says that any connection that 4.8 step 4 counted signs in once. Done 2026-12-05: a maintenance notice went to every owner and to the public status page.

## 1. Code

- [x] 1.1 Serve authorize, consent completion and decline, token, register and revoke under `/api/evermatter/oauth`, and keep the legacy path
- [x] 1.2 Serve each path's authorization-server metadata, naming that path's issuer
- [x] 1.3 Name the Evermatter issuer in the protected-resource metadata of every MCP host except the company host
- [x] 1.4 Post the consent page to the Evermatter path
- [x] 1.5 Update the runbook's OAuth section
- [x] 1.6 Name the scopes in each issuer's own spelling, accept both spellings on either path, keep storing the legacy names, and show the Evermatter names on the consent page
- [x] 1.7 Point the browser journey at the Evermatter path, with one case on the legacy path; the proof is a green "Exomem journey end-to-end" job in CI on this change
- [x] 1.8 Record, per app origin, the last successful legacy token call: a code exchange or a refresh (migration `0113`). Authorize, register and revoke are not recorded, because a caller without credentials can reach them

## 2. Before merge

- [x] 2.1 Count the live token families on resource `https://mcp.evermatter.ai/mcp` by client kind (pinned, client metadata document, dynamic registration), read-only; the operator decides from that count whether those people get a notice. Counted 2026-12-06 by client mode; the operator decided on no service notice

## 3. Production

- [x] 3.1 After the web deploy, check that `https://evermatter.ai/.well-known/oauth-authorization-server/api/evermatter/oauth` names `https://evermatter.ai/api/evermatter/oauth` and the Evermatter scopes, and that the legacy document still names `https://evermatter.ai/api/exomem/oauth` and the legacy scopes
- [x] 3.2 After the web deploy and before the gateway roll, check that an existing connection refreshes its access token and answers a tool call. Result: before the roll only the route was checked, because no connection was at hand that could be watched. The refresh itself was seen after the roll, in 3.4
- [x] 3.3 Roll the gateway image, record its time as the rollback trigger and the start of the retirement window, then check that the protected-resource metadata of `mcp.evermatter.ai` names `https://evermatter.ai/api/evermatter/oauth` and the Evermatter scopes, and that `exomem.substratesystems.io` still names `https://substratesystems.io/api/exomem/oauth`
- [x] 3.4 After the gateway roll, check that a connection made before it still answers a tool call after its access token expires, and that a new connection signs in under the Evermatter path. Result, December 2026: a connection from before the roll answered tool calls after its access token had expired, without a new sign-in, and the scan of a new directory listing signed in anew at the address that the metadata names
- [x] 3.5 Before the directory submission, the operator reconnects their own connections, so each shows the Evermatter path. Result: dropped. The submission did not need it, and a connection on the legacy path keeps working

## 4. Archive

- [x] 4.1 At archive, remove this change's `too-long change/serve-oauth-under-evermatter-path/...` keys from `openspec/strict-baseline.json`, and run the strict gate before and after

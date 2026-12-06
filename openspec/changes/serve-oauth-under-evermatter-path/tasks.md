## 1. Code

- [x] 1.1 Serve authorize, consent completion and decline, token, register and revoke under `/api/evermatter/oauth`, and keep the legacy path
- [x] 1.2 Serve each path's authorization-server metadata, naming that path's issuer
- [x] 1.3 Name the Evermatter issuer in the protected-resource metadata of every MCP host except the company host
- [x] 1.4 Post the consent page to the Evermatter path
- [x] 1.5 Update the runbook's OAuth section

## 2. Production

- [ ] 2.1 After the web deploy, check that `https://evermatter.ai/.well-known/oauth-authorization-server/api/evermatter/oauth` names `https://evermatter.ai/api/evermatter/oauth`, and that the legacy document still names `https://evermatter.ai/api/exomem/oauth`
- [ ] 2.2 Roll the gateway image, then check that the protected-resource metadata of `mcp.evermatter.ai` names `https://evermatter.ai/api/evermatter/oauth` and that `exomem.substratesystems.io` still names `https://substratesystems.io/api/exomem/oauth`
- [ ] 2.3 After the gateway roll, check that a connection made before it still answers a tool call after its access token expires, and that a new connection signs in under the Evermatter path

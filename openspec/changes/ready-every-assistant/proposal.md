## Why

Evermatter Cloud plans for 10,000 tenants (`openspec/project.md`). Three things stop a directory launch of an assistant that serves many people.

1. Several OAuth and gateway limits count the calls of every user of one assistant together. One claude.ai client ID serves all Claude users, and an assistant's servers call from a few network addresses. One test account never reaches these limits. A launch does: the client ceiling allowed about 12 new connections a minute, and the token limit allowed 30 calls a minute for all of an assistant's users.
2. A refused authorize request gives the client one `invalid_request` for six different checks. The operator cannot tell which check locked a connector out.
3. A new person who starts from an app's window receives an email whose link opens in their default browser, not in the app's window. The owner sign-in email already carries a code that finishes sign-in in the requesting window. The start email and the invitation email do not.

## What Changes

- A limit that the users of one assistant share counts failures only, and an unused registration no longer holds a slot for a day:
  - The per-client authorize ceiling (120 per 10 minutes) is removed, because a client ID is public and a ceiling on it lets anyone lock every user of an assistant out. The per-network-address authorize limit stays, and keys an IPv6 address by its /64.
  - The token endpoint's per-network-address limit (30 a minute, every call) counts refused calls only, 120 a minute, and checks the credential first: a valid credential is served whatever the count, and a refused call gets a 429 in place of its refusal once the count is spent. A refresh token also draws on a limit per grant, 10 in 10 minutes, taken after its row is found. One coarse ceiling, 6,000 token calls a minute per network address, is taken before the form is read and bounds the work one network address can cause.
  - Dynamic client registration rises from 5 to 500 per 10 minutes per network address. The generic client partition bound rises from 50,000 to 500,000 (migration 0107). A generic client that no grant ever named retires after 1 hour instead of 1 day, and the sweep retires up to 1,000 per partition per run instead of 100.
  - A registration that the network address's limit refused answers 429 with `Retry-After` while the lane is enabled, so an assistant that registers a client for each user retries. Every other refusal stays the empty 404.
  - The gateway's per-network-address limit counts failed or missing bearers only, at 120 a minute, checked after the bearer. A resolved bearer takes only the per-tenant identity limit, which is unchanged.
  - The limit on CIMD client auto-registration keeps its value and keys an IPv6 address by its /64.
- A refused or admitted authorize request emits one content-free event that names the reason, the client kind and which of `resource`, `scope` and `offline_access` were present. For an operator-registered client it also names the platform, and for a CIMD client the metadata host. The client still sees the same answer.
- The start email and the operator-invitation email that a start request sends carry a six-digit code. A person types it in the app's own window, and it does exactly what the link does in that browser:
  - The code derives from the link's token digest under the control-plane key, with its own label for the start email and for the invitation email. Nothing new is stored except an attempt counter, a browser-proof digest and one index.
  - The system accepts the code only from the browser that requested the email.
  - The system counts five tries per link before comparing, and two failure budgets bound guessing across links: 20 a day per email address and 50 an hour per network address, for an owner's code and a new person's code alike.
  - A correct code admits the person, resumes a live app request and completes a covered invitation's connection in the same step.
  - The waiting page shows the "Sign-in code" field for these emails.
  - Waitlist, place-opened, friend, covered and other operator invitation emails carry no code, because they carry no link that a browser requested.
- Unit cases run each documented assistant redirect and metadata document (Perplexity, Cursor, VS Code and Gemini) through the real admission functions, so a later tightening that would lock one out fails a test. Grok's connector redirect is already admitted by an existing registration integration case. Mistral documents no redirect yet: its case follows from a live run.

## Capabilities

### Modified Capabilities

- `exomem-hosted-access`: a new person's start email and invitation email carry a code that finishes admission in the requesting window, under a bounded, uniform-refusal rule; both kinds of code share an hourly failure budget per network address.
- `exomem-hosted-mcp-oauth`: limits that count failures, not the successes of many users; a valid credential is served whatever a network address's failure count; a registration past the network address's limit names its wait while the lane is enabled; a generic client that no grant named retires after an hour; a refused authorize request names its reason in an operator event.

## Impact

- `src/lib/exomem-hosted/rate-limit.ts` (every limit value), `src/app/api/exomem/oauth/{authorize,token,register}/route.ts`, `src/lib/exomem-hosted/db.ts` (the seconds left in a window), `src/exomem-gateway/cloud-handler.ts`, `migrations/0107_exomem_raise_generic_client_bound.sql`
- `src/lib/exomem-hosted/oauth-store.ts` (the sweep's unused-client grace and cap, the refresh token's grant lookup), `cloud-oauth.ts`
- `src/lib/exomem-hosted/oauth.ts`, `oauth-continuity.ts`, `observability.ts` (the refusal reason and event)
- `migrations/0108_exomem_invite_code_binding.sql`: two columns and a partial index on `exomem_invites`
- `src/lib/exomem-hosted/{security,access,db,self-serve-admission,cloud-admission,invite-redemption,email-outbox}.ts`, `src/app/api/exomem/access/{redeem,magic-link/code}/route.ts`
- `src/lib/email-templates/exomem-access.ts`, `src/app/exomem/_journey/sign-in-code-form.tsx`, the email preview samples
- The gateway change ships separately: the gateway image reads the limit from `rate-limit.ts`, so it needs its own image build and Helm roll.
- `docs/runbooks/exomem-cloud-operations.md` (the limits list and the setting `EXOMEM_OAUTH_UNUSED_GENERIC_CLIENT_GRACE_HOURS`)

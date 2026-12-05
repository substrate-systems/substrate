## Why

Evermatter Cloud plans for 10,000 tenants (`openspec/project.md`). Three things stop a directory launch of an assistant that serves many people.

1. Several OAuth and gateway limits count the calls of every user of one assistant together. One claude.ai client ID serves all Claude users, and an assistant's servers call from a few network addresses. One test account never reaches these limits. A launch does: the client ceiling allowed about 12 new connections a minute, and the token limit allowed 30 calls a minute for all of an assistant's users.
2. A refused authorize request gives the client one `invalid_request` for six different checks. The operator cannot tell which check locked a connector out.
3. A new person who starts from an app's window receives an email whose link opens in their default browser, not in the app's window. The owner sign-in email already carries a code that finishes sign-in in the requesting window. The start email and the invitation email do not.

## What Changes

- A limit that the users of one assistant share never refuses a valid credential, and the sweep keeps free slots in the registration partition:
  - The per-client authorize ceiling (120 per 10 minutes) is removed, because a client ID is public and a ceiling on it lets anyone lock every user of an assistant out. The per-network-address authorize limit stays, and keys an IPv6 address by its /64.
  - The token endpoint's per-network-address limit (30 a minute, every call) becomes one coarse ceiling of 6,000 token calls a minute, taken before the form is read, and a refused credential always gets its real 400 or 401. A refresh token also draws on a limit per refresh family, 200 in 10 minutes, counting only a live token of the presenting client and sized for the 65 parallel chains that one shared credential can hold. The revocation limit becomes a coarse ceiling of 6,000 a minute, keyed by the /64 for an IPv6 address.
  - Dynamic client registration rises from 5 to 500 per 10 minutes per network address, and an IPv6 address also draws on a limit of 5,000 per 10 minutes for its /48 while fewer than 15,000 generic slots are free, so a holder of many /64s is bounded once the partition is under pressure. The generic client partition bound rises from 50,000 to 500,000 (migration 0107). The once-a-minute sweep keeps 15,000 slots free in the generic partition by retiring the oldest clients that no grant ever named, that hold nothing live and that were untouched for an hour, so a flood replaces only unused rows (migration 0109). It chooses them before it takes the cohort lock and checks them again under it. The sweep retires up to 1,000 idle clients per partition per run instead of 100.
  - A generic client may register a private-use scheme redirect, such as Cursor's `cursor://` callback, and a redirect list that mixes a usable entry with one nobody can deliver to registers the usable ones and answers with them.
  - A registration that a network limit refused, or a full partition refused, answers 429 with `Retry-After` while the lane is enabled, so an assistant that registers a client for each user retries. Every other refusal stays the empty 404.
  - A flood past 15,000 registrations a minute, or past the partition's free slots within one hour, keeps registrations at 429 until it stops or its clients pass the hour. Under pressure one IPv6 /48 cannot make such a flood alone.
  - The gateway keeps no per-address bucket. A missing or wrong bearer gets its real 401, and a resolved bearer takes only the per-tenant identity limit, which is unchanged.
  - The limit on CIMD client auto-registration keeps its value and keys an IPv6 address by its /64.
  - A request that fails before consent, for a client whose redirect is a private-use scheme, ends on an Evermatter page instead of launching the app. The consent page and the Home app list name such a client by its scheme, as the app's own claim, never by the text after it.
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
- `exomem-hosted-mcp-oauth`: a shared limit never refuses a call whose credential is valid; a registration past the network address's limit names its wait while the lane is enabled; the sweep keeps free slots in the generic partition and a full one answers a registration with 429; generic registration admits a private-use scheme redirect and drops redirects it cannot use; a refused authorize request names its reason in an operator event.

## Impact

- `src/lib/exomem-hosted/rate-limit.ts` (every limit value), `src/app/api/exomem/oauth/{authorize,token,register}/route.ts`, `src/lib/exomem-hosted/db.ts` (the seconds left in a window), `src/exomem-gateway/cloud-handler.ts`, `migrations/0107_exomem_raise_generic_client_bound.sql`
- `src/lib/exomem-hosted/oauth-store.ts` (the sweep's headroom step, its cap, the refresh token's family lookup), `oauth-client-admission.ts`, `src/lib/exomem/oauth-redirect.ts`, `cloud-oauth.ts`
- `migrations/0109_exomem_generic_client_eviction.sql`: a column, a trigger and a partial index for the sweep's headroom step
- `src/lib/exomem-hosted/oauth.ts`, `oauth-continuity.ts`, `observability.ts` (the refusal reason and event)
- `src/app/api/exomem/oauth/authorize/route.ts`, `src/app/exomem/authorize/cannot-start/page.tsx`, `src/app/exomem/_journey/copy.ts` (the page for a private-use client's pre-consent error; its copy is new and awaits the owner's approval), `oauth-client-identity.ts`, `owner-apps.ts` (a private-use client's name)
- `migrations/0108_exomem_invite_code_binding.sql`: two columns and a partial index on `exomem_invites`
- `src/lib/exomem-hosted/{security,access,db,self-serve-admission,cloud-admission,invite-redemption,email-outbox}.ts`, `src/app/api/exomem/access/{redeem,magic-link/code}/route.ts`
- `src/lib/email-templates/exomem-access.ts`, `src/app/exomem/_journey/sign-in-code-form.tsx`, the email preview samples
- The gateway change ships separately: the gateway image reads the limit from `rate-limit.ts`, so it needs its own image build and Helm roll.
- `docs/runbooks/exomem-cloud-operations.md` (the limits list, the registration bound and the sweep's headroom step)

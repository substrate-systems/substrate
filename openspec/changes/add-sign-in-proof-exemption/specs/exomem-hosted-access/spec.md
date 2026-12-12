## MODIFIED Requirements

### Requirement: The start form is protected by a Turnstile challenge

The start form SHALL check every request with a Cloudflare Turnstile challenge, except a request from the production sign-in proof: the start route SHALL skip the challenge only when `EXOMEM_SIGN_IN_PROOF_ADDRESSES` lists the request's normalized address and the request's `x-evermatter-sign-in-proof` header equals `EXOMEM_SIGN_IN_PROOF_SECRET`, compared in constant time. When either setting is empty or unset, no request SHALL skip the challenge. A request that skips it SHALL log `access.start.challenge_exempted` and SHALL remain subject to every start and code-failure rate limit. The form MUST fail closed only when the service reports a token error (`missing-input-response`, `invalid-input-response` or `timeout-or-duplicate`), or when the verified hostname or action differs from the expected one. For every other failure, the form SHALL fall back to the rate limits and the server SHALL log an error. The former sign-in link route SHALL use the same handler.

#### Scenario: Challenge token is missing, invalid or reused

- **WHEN** the request is not exempt as the sign-in proof and carries a missing, invalid or already used challenge token
- **THEN** the system answers 400 `challenge_failed` before it reads the email for anything but the proof exemption check

#### Scenario: Hostname differs

- **WHEN** the service verifies the token but reports a hostname other than the public host
- **THEN** the system answers 400 `challenge_failed`

#### Scenario: Action differs

- **WHEN** the service verifies the token but reports an action other than `start`
- **THEN** the system answers 400 `challenge_failed`

#### Scenario: The check cannot run

- **WHEN** the service answers 408, 429 or a 5xx status, the request fails in transport, the service reports `internal-error`, the secret is missing or rejected, or a test secret runs in production
- **THEN** the request continues under the per-address and per-network rate limits
- **AND** the server logs an error

#### Scenario: Former sign-in route is called

- **WHEN** a caller posts to the former sign-in link route
- **THEN** the same challenge, rate limits and minimum response time apply

#### Scenario: A test address with the proof secret skips the challenge

- **GIVEN** both proof settings are set and list `proof@example.com`
- **WHEN** a start request for `Proof@Example.com` carries the proof secret and no challenge token
- **THEN** the request reaches the start flow and its rate limits

#### Scenario: Another address with the proof secret meets the challenge

- **GIVEN** both proof settings are set and list `proof@example.com`
- **WHEN** a start request for `someone@example.com` carries the proof secret and no challenge token
- **THEN** the system answers 400 `challenge_failed`

#### Scenario: A wrong or missing proof secret meets the challenge

- **GIVEN** both proof settings are set and list `proof@example.com`
- **WHEN** a start request for `proof@example.com` carries a wrong proof secret or none, and no challenge token
- **THEN** the system answers 400 `challenge_failed`

#### Scenario: A missing proof setting turns the exception off

- **GIVEN** either proof setting is empty or unset
- **WHEN** a start request for `proof@example.com` carries the proof secret and no challenge token
- **THEN** the system answers 400 `challenge_failed`

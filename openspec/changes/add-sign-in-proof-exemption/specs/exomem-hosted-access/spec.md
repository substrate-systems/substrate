## ADDED Requirements

### Requirement: The sign-in proof's test addresses may skip the start form's bot check

The start route SHALL skip the Turnstile verification for a start request only
when `EXOMEM_SIGN_IN_PROOF_ADDRESSES` lists the request's normalized address and
the request's `x-evermatter-sign-in-proof` header equals
`EXOMEM_SIGN_IN_PROOF_SECRET`, compared in constant time. When either setting is
empty or unset, the exemption SHALL NOT apply. An exempt request SHALL record
`access.start.challenge_exempted` and SHALL remain subject to every start and
code-failure rate limit.

#### Scenario: A test address with the secret skips the bot check

- **GIVEN** both settings are set and list `proof@example.com`
- **WHEN** a start request for `Proof@Example.com` carries the secret and no Turnstile token
- **THEN** the request reaches the start flow and its rate limits

#### Scenario: Another address with the secret keeps the bot check

- **GIVEN** both settings are set and list `proof@example.com`
- **WHEN** a start request for `someone@example.com` carries the secret and no Turnstile token
- **THEN** the response is 400 `challenge_failed`

#### Scenario: A wrong or missing secret keeps the bot check

- **GIVEN** both settings are set and list `proof@example.com`
- **WHEN** a start request for `proof@example.com` carries a wrong secret or none, and no Turnstile token
- **THEN** the response is 400 `challenge_failed`

#### Scenario: A missing setting turns the exemption off

- **GIVEN** either setting is empty or unset
- **WHEN** a start request for `proof@example.com` carries the secret and no Turnstile token
- **THEN** the response is 400 `challenge_failed`

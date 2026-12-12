## MODIFIED Requirements

### Requirement: Login Reuses Invite And Magic-Link Identity Without Setup

An OAuth authorization transaction SHALL resume through the email-bound invite redemption, the non-enumerating sign-in code or a passkey, with the second step first for an account with a factor, and SHALL derive identity and tenant only from server state. A first authorization with a complimentary invite MUST run as one transaction under the capacity lock: check free capacity, consume the invite, resolve or create the identity, tenant, entitlement and one cell row, create the browser session recorded as `redeemed_session_id`, create the client grant and issue a one-time code. A paid invite SHALL admit the same tenant, cell row and session without a grant or code, and consent SHALL continue at checkout. An owner's connectable tenant SHALL receive the new client grant.

#### Scenario: New invitee authorizes from an app

- **WHEN** an invite-bound user completes the invite step during a client authorization with a complimentary invite and Cloud capacity is free
- **THEN** the transaction creates or resolves exactly one identity, browser session, tenant, entitlement, running cell row, client grant, and one-time authorization code
- **AND** the user reaches the app without another setup page

#### Scenario: New invitee holds a paid invite

- **WHEN** the invite-bound user completes the invite step with a paid invite
- **THEN** the transaction creates the tenant, an entitlement awaiting checkout, a stopped cell row and the browser session without a grant or code
- **AND** the consent page continues at checkout

#### Scenario: Existing entitled owner authorizes another client

- **WHEN** an identity that already owns a connectable Exomem tenant authorizes another admitted client
- **THEN** the new client grant binds to the existing tenant
- **AND** no invite, tenant, entitlement, or cell row is created or consumed

#### Scenario: An owner with a factor authorizes from an app

- **WHEN** an owner signs in with a passkey, or with the emailed code and the second step, in an app's authorization window
- **THEN** the window continues to that app's consent step and the new client grant binds to the owner's tenant

#### Scenario: An existing owner with a factor redeems an invite during authorization

- **WHEN** an owner whose account holds a passkey or an authenticator app redeems an invite in an app's authorization window
- **THEN** the window receives the second step, and the invite, session and client grant wait for it
- **AND** a refused or expired second step leaves the invite unused and creates no grant

#### Scenario: A recovery session reaches consent

- **WHEN** a browser with a recovery session opens an app's consent step
- **THEN** authorization does not complete and no client grant is created
- **AND** the page says "Sign in on Home to finish recovery"

#### Scenario: User is not eligible

- **WHEN** the signed-in identity has no unspent invite and no connectable tenant
- **THEN** authorization does not complete
- **AND** no tenant, entitlement, OAuth grant, or cell row is created

#### Scenario: Invite is expired or replayed

- **WHEN** an expired, revoked, malformed, email-mismatched, or consumed invite is presented during OAuth authorization
- **THEN** admission refuses it with the same privacy-preserving answer as every other invalid invite
- **AND** the OAuth transaction cannot override the invite email or select a tenant

#### Scenario: Capacity is exhausted

- **WHEN** a first eligible authorization finds no free Cloud capacity
- **THEN** authorization returns the retryable `HOSTED_ADMISSION_CLOSED` outcome
- **AND** the invite remains usable and no tenant, entitlement, client grant, or cell row is created

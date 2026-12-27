# exomem-hosted-access Specification

## Purpose

Define Exomem access by email, invitation or waitlist place, product-scoped browser sessions, account privacy, and the path from authentication to a connected assistant.

## Requirements

### Requirement: Exomem access is invite only during alpha

The system SHALL allow only an authenticated operator to create an Exomem alpha invite. Each invite MUST be bound to one normalized email address, an entitlement source, an expiration, and a single high-entropy token whose digest rather than plaintext is stored.

#### Scenario: Operator creates a complimentary invite

- **WHEN** an operator with valid Exomem invite authority creates an unexpired complimentary invite for an email address
- **THEN** the system stores a single-use digest-bound invite and returns or delivers one redemption URL
- **AND** the plaintext token is not written to logs or retained in the database

#### Scenario: Public caller attempts to create an invite

- **WHEN** a caller without operator authority invokes the invite creation boundary
- **THEN** the system rejects the request without revealing invite or account state

### Requirement: Invite redemption is email bound, atomic, and idempotent

Redeeming a valid invite SHALL atomically consume it, resolve or create the Exomem identity for its bound email, resolve exactly one tenant, project entitlement and create a product session.
The caller MUST NOT replace the bound email or choose a tenant. Exomem identity MUST remain independent of other products.

#### Scenario: New invitee redeems a valid invite

- **WHEN** a person accepts the displayed bound email and redeems a valid unused invite before expiry
- **THEN** the system creates or resolves one Exomem identity, tenant, entitlement and product session
- **AND** retries converge without creating a second tenant

#### Scenario: A previous address receives another invitation

- **WHEN** an address previously belonged to an Exomem identity that has confirmed another address
- **THEN** redemption never attaches the old address to that identity or its tenant
- **AND** after the identity switch it may create an independent Exomem identity

#### Scenario: An erased address receives a fresh invitation after an operator ban

- **WHEN** a fully deleted account leaves a blocked principal and a new valid invitation is redeemed at its erased address
- **THEN** admission creates an independent identity and tenant
- **AND** the old principal, tenant and credentials remain blocked
- **AND** the system retains no address fingerprint to connect the deleted principal to the new account

#### Scenario: Consumed or expired invite is replayed

- **WHEN** a consumed, revoked, malformed or expired invite token is presented
- **THEN** redemption fails with a stable non-enumerating error
- **AND** no session, tenant, entitlement, or provisioning operation is created

#### Scenario: Caller attempts to replace the invite email

- **WHEN** a redemption request includes an email different from the invite's bound email
- **THEN** the supplied email is ignored or rejected
- **AND** no identity or tenant is created for the supplied address

### Requirement: Exomem browser sessions are product scoped and revocable

The system SHALL issue Exomem-specific opaque browser sessions using secure cookie attributes, store only a digest of each session secret, enforce expiration and revocation, and keep those sessions independent from Endstate account sessions.

#### Scenario: Signed-in user opens Exomem Home

- **WHEN** a request carries a valid unexpired Exomem session cookie
- **THEN** the system resolves exactly one user identity and permits product-scoped Home access
- **AND** the response does not expose the session secret, internal user ID, tenant ID, or cell credential

#### Scenario: Session is missing, expired, or revoked

- **WHEN** a protected Exomem route receives no valid Exomem session
- **THEN** it fails closed or redirects to the Exomem sign-in experience
- **AND** an Endstate session alone does not authorize Exomem

#### Scenario: User signs out

- **WHEN** a signed-in user completes a CSRF-valid sign-out
- **THEN** the server revokes the stored session and clears the browser cookie
- **AND** replaying the former cookie does not restore access

### Requirement: Browser mutations resist cross-site request forgery

Every cookie-authenticated state-changing Exomem browser route MUST validate same-origin request context and a session-bound CSRF value. Read-only navigation MUST NOT mutate tenant, billing, transfer, or lifecycle state.

#### Scenario: Valid same-origin capture

- **WHEN** a signed-in Home client sends a same-origin request with its valid CSRF value
- **THEN** the mutation may continue through the normal entitlement and gateway checks

#### Scenario: Cross-site request attempts a mutation

- **WHEN** a valid session cookie accompanies a mutation with a missing or conflicting origin or CSRF value
- **THEN** the system rejects it before issuing a cell, Paddle, transfer, or lifecycle request

### Requirement: Existing users can request a non-enumerating sign-in link

An identity that already owns an active Exomem tenant SHALL be able to request a short-lived, single-use sign-in link by email. The public response MUST be indistinguishable for known and unknown addresses, and requesting a link MUST NOT create an account or tenant.

#### Scenario: Existing Exomem owner requests a link

- **WHEN** an existing owner submits their normalized email within rate limits
- **THEN** the system sends a short-lived single-use sign-in link and returns the generic acknowledgement

#### Scenario: Unknown address requests a link

- **WHEN** an address with no Exomem tenant submits the same request
- **THEN** the system returns the same generic acknowledgement without creating identity, tenant, entitlement, or email disclosure

### Requirement: One identity owns at most one Exomem tenant in the alpha

The control plane SHALL enforce one owner-to-tenant mapping per identity and SHALL reject ambiguous ownership rather than selecting a default or most recently used tenant.

#### Scenario: Concurrent redemption targets one identity

- **WHEN** concurrent valid operations attempt to create an Exomem tenant for the same user identity
- **THEN** the database converges on one tenant and both operations resolve that tenant or one receives a stable conflict

#### Scenario: Ownership lookup is ambiguous

- **WHEN** control-plane state would resolve an authenticated owner to zero or more than one active tenant
- **THEN** protected routing fails closed with a content-free stable error

### Requirement: Invitation and sign-in surfaces preserve account privacy

Public access responses and operational logs MUST NOT reveal whether an email has an account, and MUST NOT include invite tokens, sign-in tokens, session secrets, cell credentials, or raw email where an opaque reference suffices.

#### Scenario: Sensitive access sentinel reaches an error path

- **WHEN** an invite, sign-in, or session operation fails while carrying a sensitive sentinel
- **THEN** application logs and returned diagnostics omit the token or secret
- **AND** public responses disclose no additional account-existence information

### Requirement: Successful onboarding reaches a useful memory flow

After valid invite redemption, the system SHALL show deterministic provisioning progress and SHALL lead a ready tenant through one capture followed by one recall without requiring local installation, GitHub, Markdown, MCP, vault paths, or billing details for a complimentary invite.

#### Scenario: Cell becomes ready normally

- **WHEN** an invited user's cell reaches ready state within the target window
- **THEN** Home offers a plain-language first capture and immediate recall flow
- **AND** the user can complete it without encountering infrastructure or schema terminology

#### Scenario: Provisioning is delayed

- **WHEN** the cell is not yet ready
- **THEN** Home displays a content-free progress state, automatically refreshes, and offers a request ID for support
- **AND** it does not accept a write that could be lost or routed elsewhere

### Requirement: Sign-in links can complete in another browser

The system SHALL accept a single-use sign-in link in another browser after the person confirms its account email. The server MUST check that email before consuming the token or creating a session. Matching browser proof SHALL retain the email-free path. A supplied email MUST always be checked. Email confirmation checks account intent, not another factor.

#### Scenario: Original browser completes sign-in

- **WHEN** the person explicitly continues with a valid link and matching browser proof
- **THEN** only that browser receives a product session without an email prompt
- **AND** its live OAuth continuation remains available

#### Scenario: Another browser completes sign-in

- **WHEN** the browser lacks matching proof and the person submits the correct account email with a valid link
- **THEN** the server atomically consumes the link and creates one session for the completing browser
- **AND** it opens Home without carrying any other OAuth continuation
- **AND** the requesting browser receives no session

#### Scenario: Email is required without disclosing token state

- **WHEN** a redemption without email cannot authenticate through browser proof
- **THEN** it asks for email without revealing token validity or the target address
- **AND** an existing recovery receipt retains its current limited recovery authority

#### Scenario: Wrong email leaves a valid link usable

- **WHEN** the supplied email differs from the authoritative account address, even with matching browser proof
- **THEN** the server returns a generic failure without consuming the link or creating a session
- **AND** a corrected attempt can succeed

#### Scenario: Navigation or invalid redemption cannot authenticate

- **WHEN** a link is prefetched or opened without explicit confirmation, or redemption fails origin or input validation
- **THEN** no session is created and no valid token is consumed

#### Scenario: Token safeguards remain in force

- **WHEN** the link is expired, revoked, consumed, superseded, undelivered or bound to an unavailable or different tenant
- **THEN** email confirmation cannot authenticate it
- **AND** concurrent successful attempts create at most one session

### Requirement: A sign-in code finishes sign-in in the requesting window

Every owner sign-in email SHALL carry a six-digit code derived from its link token, so that the link and the code are one single-use credential. The system SHALL accept the code only from the browser that holds the email's browser proof. A correct code SHALL sign in that browser under the link's safeguards and SHALL resume that browser's live OAuth continuation as the link does.

#### Scenario: App window signs in with the code

- **WHEN** a person starts sign-in from an app's window and types the correct code from the email in that window
- **THEN** that window receives a session and continues to the waiting app's consent step
- **AND** the link in that email no longer works

#### Scenario: Code from another browser is refused

- **WHEN** a correct code is submitted from a browser that lacks the email's browser proof
- **THEN** the system refuses it without consuming the token

#### Scenario: A used or superseded credential refuses both forms

- **WHEN** the link was used, or a newer sign-in email superseded it
- **THEN** its code is refused

#### Scenario: The app's authorization expired

- **WHEN** a correct code arrives with a form nonce whose authorization has expired
- **THEN** the browser is signed in and sent to the expired-request page, which tells the person to start again from the app

### Requirement: Sign-in code tries are bounded

The system SHALL count each code try before comparing it and MUST refuse a token's code after five tries. Each failed code SHALL draw on a daily failure budget per account. While that budget is spent, the system MUST refuse codes for that account, and the link SHALL remain usable.

#### Scenario: Parallel guesses are capped

- **WHEN** many wrong codes for one token arrive at the same time
- **THEN** at most five are compared
- **AND** the token's code is refused afterwards even when correct

#### Scenario: Spent budget leaves the link working

- **WHEN** an account's daily code failure budget is spent
- **THEN** a correct code for that account is refused
- **AND** a valid link for that account still completes sign-in

#### Scenario: A typo keeps the remaining tries

- **WHEN** a wrong code is refused
- **THEN** the browser keeps its browser proof, so a corrected code or the link still completes in that browser

### Requirement: Sign-in code refusals reveal nothing

Every sign-in code refusal MUST have the same status, body and minimum duration, so that it reveals neither whether an account exists nor the state of its token.

#### Scenario: Refusals look alike

- **WHEN** a code is refused because the browser proof is missing, the format is wrong, the code is wrong, the token is spent or the budget is spent
- **THEN** each refusal returns the same status and body after the same minimum duration

### Requirement: The owner's browser session issues an access-log code

The service SHALL issue an access-log code only to the owner's signed-in browser session. A request that carries an app's token SHALL be refused with an error that names the access log page, and SHALL write no code.

#### Scenario: The owner makes a code

- **WHEN** the owner asks for a code on the access log page while signed in
- **THEN** the service returns a code that opens the log until it expires

#### Scenario: A connected app asks for a code

- **WHEN** a request to issue a code carries a connected app's token
- **THEN** the service answers 403 `ACCESS_LOG_BROWSER_REQUIRED` and writes no code

### Requirement: A page shows only as a page of its own

Every page of the site SHALL tell the browser not to show it inside another page, through `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`.

#### Scenario: A browser opens an app page

- **WHEN** a browser asks for the consent page, sign-in, Home or another app page, under `/exomem/` or at the product site's root
- **THEN** the response carries both headers

#### Scenario: A browser opens a public page

- **WHEN** a browser asks for the product's landing page or its documentation
- **THEN** the response carries both headers

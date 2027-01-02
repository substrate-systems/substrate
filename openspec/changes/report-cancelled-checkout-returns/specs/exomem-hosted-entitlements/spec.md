## MODIFIED Requirements

### Requirement: The server selects Paddle catalog items

Creating an Exomem checkout SHALL use server-configured active product and price identifiers. The authenticated caller MUST NOT choose an arbitrary price, product, tenant, or provider environment. The transaction SHALL contain server-generated product, user, and tenant correlation metadata, and the control plane SHALL atomically bind its identifier and provider environment to that owner before returning it. Binding MUST serialize with tenant deletion. A browser checkout return MUST be accepted only through an authenticated, CSRF-protected request that proves the exact transaction remains bound to the caller's tenant. Terminal inspection SHALL use the stored provider environment and merchant transaction access without depending on current browser, return-origin, or sale-catalog configuration; reopening a non-terminal transaction SHALL still require the complete current checkout configuration and an exact catalog and URL match.

#### Scenario: Owner starts checkout

- **WHEN** an entitled or trial owner requests Exomem checkout and a sandbox or live catalog is configured
- **THEN** the server creates a Paddle transaction for the configured Exomem price with internal correlation metadata, atomically binds it to the owner and provider environment, and returns its hosted checkout URL

#### Scenario: Caller supplies a cheaper price ID

- **WHEN** a checkout request includes a caller-selected price or product identifier
- **THEN** the field is ignored or rejected and cannot affect the server-selected catalog item

#### Scenario: No paid catalog is configured

- **WHEN** checkout is requested before an active Exomem price is configured
- **THEN** the system returns a stable billing-unavailable response
- **AND** complimentary access and normal Exomem request execution remain unaffected

#### Scenario: Owner returns from checkout

- **WHEN** an authenticated owner returns with a transaction reference in the checkout URL
- **THEN** Home removes the reference from browser history and opens Paddle.js only after a CSRF-protected server check proves that exact transaction is still bound to the owner's tenant in the configured environment
- **AND** a transient validation or Paddle.js failure retains the candidate only in session-scoped browser state and offers explicit retry or dismissal, with retry revalidating before any checkout opens

#### Scenario: Pending checkout was canceled

- **WHEN** the transaction bound to a tenant is terminally canceled before checkout resumes
- **THEN** the control plane compare-and-clears that exact reference
- **AND** an explicit new-checkout request may bind one replacement while an authenticated checkout return answers that the payment was cancelled, without opening Paddle.js
- **AND** the terminal return remains recoverable after the active checkout catalog, browser token, or public return origin rotates away
- **AND** a concurrent replacement or deletion cannot be overwritten

#### Scenario: Pending checkout completed before checkout resumes

- **WHEN** the transaction bound to a tenant is already completed and identifies its subscription
- **THEN** the control plane promotes the subscription and customer references, durably schedules and attempts immediate reconciliation, settles an authenticated checkout return back to Home even if that immediate attempt is transiently unavailable, and does not create a second transaction
- **AND** the terminal return remains recoverable after the active checkout catalog, browser token, or public return origin rotates away

## ADDED Requirements

### Requirement: A checkout return reports what became of the payment

The answer to a checkout return SHALL keep a made payment, a canceled transaction and an unknown payment apart. No page SHALL report a payment for a canceled or an unknown one.

#### Scenario: Owner returns to a canceled payment

- **WHEN** an owner returns to a first checkout or a resubscription whose transaction Paddle reports as canceled
- **THEN** the page says that this payment was cancelled and that nothing was charged for it, and never that the owner is subscribed
- **AND** it offers a new checkout only when the account may buy one, and starts none before the owner asks
- **AND** a reload does not ask about the canceled transaction again

#### Scenario: Returned payment is unknown

- **WHEN** Paddle gives no clear state for the returned transaction, or the account's binding changed while Paddle answered
- **THEN** the server reports neither a payment nor a cancellation
- **AND** the page says that it could not check the checkout

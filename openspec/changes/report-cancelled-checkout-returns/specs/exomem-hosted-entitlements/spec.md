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
- **THEN** an authenticated checkout return answers that the payment was cancelled, without opening Paddle.js, and keeps the reference
- **AND** an explicit new-checkout request compare-and-clears that exact reference and may bind one replacement
- **AND** the terminal return remains recoverable after the active checkout catalog, browser token, or public return origin rotates away
- **AND** a concurrent replacement or deletion cannot be overwritten

#### Scenario: Pending checkout completed before checkout resumes

- **WHEN** the transaction bound to a tenant is already completed and identifies its subscription
- **THEN** the control plane promotes the subscription and customer references, durably schedules and attempts immediate reconciliation, settles an authenticated checkout return back to Home even if that immediate attempt is transiently unavailable, and does not create a second transaction
- **AND** the terminal return remains recoverable after the active checkout catalog, browser token, or public return origin rotates away

## ADDED Requirements

### Requirement: A checkout return reports what became of the payment

The answer to a checkout return SHALL keep a made payment, a canceled transaction and an unknown payment apart. A payment is made when Paddle reports its transaction as `paid`, `completed`, `billed` or `past_due`. Every ask about the same bound transaction SHALL get the answer that Paddle's state gives, because a return never lets go of the transaction.

#### Scenario: Owner returns to a canceled payment

- **WHEN** an owner returns to a first checkout or a resubscription whose transaction Paddle reports as canceled
- **THEN** the page says that this payment was cancelled and that nothing was charged for it, and never that the owner is subscribed
- **AND** it offers a new checkout only when the account may buy one, and starts none before the owner asks
- **AND** a reload of the return address, the back button and a second tab give the same answer, until the owner starts a new checkout

#### Scenario: Returned payment is unknown

- **WHEN** Paddle gives no clear state for the returned transaction, or the account's transaction, customer or state changed while Paddle answered
- **THEN** the server reports neither a payment nor a cancellation
- **AND** the page says that it could not check the checkout

### Requirement: The page calls a payment made only after the server does

The checkout page SHALL say that the owner is subscribed or has paid only after the server answered that the payment is made. The completion event of Paddle's form alone SHALL NOT be enough.

#### Scenario: Paddle's form completes

- **WHEN** Paddle's form reports that the checkout completed, and the server has not answered yet
- **THEN** the page says that the payment is being confirmed

#### Scenario: The server does not confirm

- **WHEN** the server answers the confirmation with an error
- **THEN** the page says that it could not check the payment, that Paddle may have received it and that the owner should not pay again
- **AND** it offers to check again, and keeps asking by itself

### Requirement: The pages and the checkout share one rule for who may buy

The answer that tells a page whether an account may buy SHALL come from the same rule that refuses a checkout. That rule SHALL require a cell that is not deleted.

#### Scenario: The unpaid place was released

- **WHEN** an owner's first checkout expired, its transaction was canceled and the place was released
- **THEN** the page says that nothing was charged and that the place is no longer held, and sends the owner to support with the support reference
- **AND** it opens no checkout and never asks the owner to sign in again for this reason

#### Scenario: The owner gets a new invitation

- **WHEN** that owner accepts a new invitation
- **THEN** the account may buy again, and a new checkout replaces the canceled one

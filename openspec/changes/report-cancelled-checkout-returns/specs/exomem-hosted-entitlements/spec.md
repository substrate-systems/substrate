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

The answer to a checkout return SHALL be one of these:

- `settled`: paid, and our records have the subscription, or it has already ended.
- `confirming`: paid, and our records do not have the subscription yet.
- `cancelled`: Paddle canceled the transaction, and charged nothing for it.
- `open`: not paid, and the checkout can be opened.

Anything else SHALL be an error, which says nothing about the payment.

#### Scenario: Owner returns to a canceled payment

- **WHEN** an owner returns to a first checkout or a resubscription whose transaction Paddle reports as canceled
- **THEN** the page says that this payment was cancelled and that nothing was charged for it, and never that the owner is subscribed
- **AND** it offers a new checkout only when the account may buy one, and starts none before the owner asks
- **AND** a reload of the return address, the back button and a second tab give the same answer, until the owner starts a new checkout

#### Scenario: Returned payment is unknown

- **WHEN** Paddle gives no clear state for the returned transaction, or the account's transaction, customer or state changed while Paddle answered
- **THEN** the server reports no payment, no confirmation in progress and no cancellation
- **AND** the page says that it could not check the checkout

### Requirement: Only a new checkout replaces a canceled one

A return SHALL NOT let go of the transaction, so every ask gets the answer that Paddle's state gives. Only a new checkout replaces it. From then on a return to the old transaction SHALL be an error.

#### Scenario: A new checkout replaced the canceled one

- **WHEN** the owner started a new checkout and returns to the address of the canceled one
- **THEN** the server answers with an error and asks Paddle nothing about it
- **AND** the page says that it could not check this checkout with the current sign-in and asks the owner to sign in again, and the new checkout stays bound

### Requirement: A payment that our records do not have yet is being confirmed

The server SHALL answer `confirming` when Paddle reports the transaction as `paid` or `completed` without a subscription. It SHALL then sell that account nothing more, and no expiry or deletion SHALL act on the payment.

A return SHALL also get `confirming` when the subscription of a paid resubscription cannot be stored yet. A deletion cancels that subscription.

#### Scenario: Paddle has the money and no subscription yet

- **WHEN** an owner returns to a transaction that Paddle reports as paid without a subscription
- **THEN** the page says that the payment is being confirmed and keeps asking, until the server answers `settled` or `cancelled`
- **AND** it offers no checkout, and never says that the owner is subscribed or that the check failed

#### Scenario: A new visit while our records await the first payment

- **WHEN** a customer is bound to the account, its state still awaits the first payment, and the owner opens the setup page or the consent page without a transaction in the address
- **THEN** the page is told the bound transaction, says that the payment is being confirmed and asks the checkout return about it
- **AND** when Paddle reports that transaction as canceled or unpaid, the page stops saying so

#### Scenario: The owner asks for a new checkout

- **WHEN** an owner asks for a new checkout while Paddle has the bound payment without a subscription, or this request stores its subscription
- **THEN** the server answers `confirming` with that transaction and creates none
- **AND** when the subscription of a paid resubscription cannot be stored, it answers with an error and creates none

### Requirement: The page calls a payment made only after the server does

The checkout page SHALL say that the owner is subscribed or has paid only after the server answered `settled`. The completion event of Paddle's form alone SHALL NOT be enough.

#### Scenario: Paddle's form completes

- **WHEN** Paddle's form reports that the checkout completed, and the server has not answered yet or answers `confirming`
- **THEN** the page says that the payment is being confirmed and keeps asking
- **AND** after 30 seconds it also offers to check again

#### Scenario: The server does not confirm

- **WHEN** the server answers the confirmation with an error, and not with `confirming`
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

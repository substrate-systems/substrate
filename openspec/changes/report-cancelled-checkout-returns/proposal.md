## Why

The server gave one answer, `settled`, for a returned checkout that was paid and for one that Paddle had canceled. The checkout page reads `settled` as paid, so a person whose payment was canceled read "You’re subscribed".

## What Changes

- The checkout return answers `cancelled` for a canceled transaction, for a first subscription and for a resubscription. The answer also says whether the account may buy a new checkout now.
- A payment that the server cannot confirm stays an error, as before. It is never reported as paid or as cancelled.
- The checkout page says "This payment was cancelled" and "Nothing was charged for it.", and offers "Subscribe" to an account that may buy.
- A return never lets go of the canceled transaction, so every ask gets the same answer. Only a new checkout replaces it.
- The page is told whether the account may buy by the same rule that refuses a checkout. An owner whose unpaid place was released after seven days reads that, and is sent to support, which can send a new invitation. Before, that owner was told to sign in again, which led back to the same page.
- The page says "You’re subscribed" only after our server has the payment. When Paddle's form completes, the page says that the payment is being confirmed. When the server fails to answer, the page says so and offers "Check again".

What is charged does not change, and no new call reaches Paddle.

## Capabilities

### Modified Capabilities

- `exomem-hosted-entitlements`: a checkout return keeps a payment, a cancellation and an unknown payment apart, and the pages and the checkout share one rule for who may buy.

## Impact

- `src/lib/exomem-hosted/billing-account.ts`, `src/components/exomem/CheckoutInline.tsx`, `src/components/exomem/inline-checkout-state.ts`, the setup page, the consent page and their tests.
- `GET /api/evermatter/account` gives one more field, `billing.placeReleased`.
- A page loaded before this change does not know `cancelled`. It shows "We couldn’t open the payment" with "Try again", and never a payment.
- To undo it, revert the change. There is no migration and no setting.

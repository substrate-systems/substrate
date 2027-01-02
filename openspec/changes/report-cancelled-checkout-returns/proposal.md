## Why

The server gave one answer, `settled`, for a returned checkout that was paid and for one that Paddle had canceled. The checkout page reads `settled` as paid, so a person whose payment was canceled read "You’re subscribed".

## What Changes

- The checkout return answers `cancelled` for a canceled transaction, for a first subscription and for a resubscription. The answer also says whether the account may buy a new checkout now.
- A payment that the server cannot confirm stays an error, as before. It is never reported as paid or as cancelled.
- The checkout page says "This payment was cancelled" and "Nothing was charged for it.", and offers "Subscribe". An account that may not buy gets "Go to Home" instead.

What is charged does not change, and no new call reaches Paddle.

## Capabilities

### Modified Capabilities

- `exomem-hosted-entitlements`: a checkout return keeps a payment, a cancellation and an unknown payment apart.

## Impact

- `src/lib/exomem-hosted/billing-account.ts`, `src/components/exomem/CheckoutInline.tsx`, `src/components/exomem/inline-checkout-state.ts` and their tests.
- A page loaded before this change does not know `cancelled`. It shows "We couldn’t open the payment" with "Try again", and never a payment.
- To undo it, revert the change. There is no migration and no setting.

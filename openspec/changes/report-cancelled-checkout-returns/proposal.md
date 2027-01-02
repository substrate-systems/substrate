## Why

The server gave one answer, `settled`, for a returned checkout that was paid and for one that Paddle had canceled. The checkout page reads `settled` as paid, so a person whose payment was canceled read "You’re subscribed".

## What Changes

- The checkout return answers `cancelled` for a canceled transaction, for a first subscription and for a resubscription. The answer also says whether the account may buy a new checkout now.
- The checkout return answers `confirming` while Paddle has the money and our records do not have the subscription yet. Paddle reports a payment before it creates the subscription, so this is a normal step. Before, the server answered it with an error, or with `settled` when a resubscription could not be stored yet.
- A payment of which Paddle gives no clear state stays an error. It is never reported as paid, as being confirmed or as cancelled.
- The billing summary names the bound first payment in `confirmingTransactionId` while its customer is known and our records still await the payment. The setup page and the consent page then ask the checkout return about that payment. Before, they said that they could not open a payment for the account.
- A request for a new checkout answers `confirming` with the bound transaction while Paddle has that payment without a subscription, or when this request stores its subscription, and sells nothing. Before, it answered with an error. It still does when the subscription of a paid resubscription cannot be stored.
- The checkout page says "This payment was cancelled" and "Nothing was charged for it.", and offers "Subscribe" to an account that may buy.
- A return never lets go of the canceled transaction, so every ask gets the same answer. Only a new checkout replaces it. After that the old transaction is no longer bound, and a return to it gets an error: the page says that it could not check this checkout with the current sign-in.
- The page is told whether the account may buy by the same rule that refuses a checkout. An owner whose unpaid place was released after seven days reads that, and is sent to support, which can send a new invitation. Before, that owner was told to sign in again, which led back to the same page.
- The page says "You’re subscribed" only after our server has the payment. When Paddle's form completes, the page says that the payment is being confirmed, and it says the same for `confirming`. It keeps asking, and after 30 seconds it also offers "Check again". Only when the server fails to answer does the page say that it could not check the payment.

What is charged does not change, and no new kind of call reaches Paddle. Each repeated ask about a canceled payment or one being confirmed costs one read at Paddle.

## Capabilities

### Modified Capabilities

- `exomem-hosted-entitlements`: a checkout return keeps a payment, a payment being confirmed, a cancellation and an unknown payment apart, and the pages and the checkout share one rule for who may buy.

## Impact

- `src/lib/exomem-hosted/billing-account.ts`, `src/lib/exomem-hosted/paddle-billing.ts`, `src/components/exomem/CheckoutInline.tsx`, `src/components/exomem/inline-checkout-state.ts`, the setup page, the consent page and their tests.
- `GET /api/evermatter/account` gives two more fields, `billing.placeReleased` and `billing.confirmingTransactionId`.
- A page loaded before this change does not know `cancelled` or `confirming`. On a return it shows "We couldn’t open the payment" with "Try again", and never a payment.
- To undo it, revert the change. There is no migration and no setting.

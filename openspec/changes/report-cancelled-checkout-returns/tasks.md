## 1. Answer

- [x] 1.1 Answer `cancelled` on both paths of the checkout return. Verify in `billing-account.test.ts`: a canceled first checkout and a canceled resubscription answer `cancelled`, a completed one answers `settled`, and an unknown one throws.
- [x] 1.2 Keep the canceled transaction bound until the owner starts a new checkout, and read the account again before the answer. Verify in `billing-account.test.ts` and `cloud-admission-postgres.integration.test.ts`.
- [x] 1.3 Tell the pages who may buy by the rule that `startOwnerCheckout` applies. Verify in `billing-account.test.ts` for each kind of account, and in `cloud-admission-postgres.integration.test.ts` from the seven-day expiry to a new invitation.
- [x] 1.4 Send the answer without a destination. Verify in the checkout route's test.
- [x] 1.5 Answer `confirming` while Paddle has the money and our records do not have the subscription, and keep the expiry, the sweep and the deletion from acting on a payment without a subscription. Verify in `paddle-billing.test.ts`, `billing-account.test.ts` and `friend-invites-postgres.integration.test.ts`.

## 2. Page

- [x] 2.1 Say that the payment was cancelled, and start a new one on request. Verify in `checkout-inline-return.test.tsx`: on return, after the time limit, for the page's own payment, after a completion event, and for an account that may not buy.
- [x] 2.2 Say "subscribed" only after the server's answer, and offer to check again when it fails. Verify in `checkout-inline-return.test.tsx`.
- [x] 2.3 Send an owner without a place to support, with and without a returned payment. Verify in `checkout-inline-return.test.tsx`.
- [x] 2.4 Say that the payment is being confirmed for `confirming`, on a return and on a new visit, and let the server decide. Verify in `checkout-inline-return.test.tsx`, and for both pages in `named-accounts-switch.test.tsx`.

## 3. Delivery

- [ ] 3.1 After the release, return to a canceled sandbox payment and read the page.

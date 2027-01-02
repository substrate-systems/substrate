## 1. Answer

- [x] 1.1 Answer `cancelled` on both paths of the checkout return. Verify in `billing-account.test.ts`: a canceled first checkout and a canceled resubscription answer `cancelled`, a completed one answers `settled`, and an unknown one throws.
- [x] 1.2 Send the answer without a destination. Verify in the checkout route's test.

## 2. Page

- [x] 2.1 Say that the payment was cancelled, and start a new one on request. Verify in `checkout-inline-return.test.tsx`: on return, after the time limit, for the page's own payment, after a completion event, and for an account that may not buy.

## 3. Delivery

- [ ] 3.1 After the release, return to a canceled sandbox payment and read the page.

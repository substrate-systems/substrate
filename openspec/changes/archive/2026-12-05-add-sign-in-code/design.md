## Context

A sign-in link is single use, bound to the requesting browser through the `exomem_magic_challenge` cookie, and can complete in another browser after email confirmation. An app's OAuth authorization lives only in the cookies of the window that started it. A code typed in that window therefore resumes the authorization without new OAuth logic.

## Decisions

- **A code typed in place, not a link that finishes the waiting window.** A link that completes whichever window is waiting would let someone start a sign-in with another person's address and gain the account when that person clicks the email. A code works only in the requesting browser and only for someone who reads the email.
- **Derived, not stored.** The code is HMAC-SHA256 under the control-plane key over a fixed label and the token digest, taken modulo 1,000,000. The sender derives it from the token it already holds, and the check derives it from the stored digest. The delivery payload is unchanged, so a revert leaves queued emails valid.
- **Tries are counted before the compare.** One conditional update increments `code_attempts` below the cap and returns the live row. Parallel guesses therefore cannot exceed five per token.
- **The account budget protects against fresh-email rounds.** Each failure takes one unit from a per-account budget of 20 a day. When it is spent, codes are refused and the link still works, so the owner is never locked out.
- **One answer, one timing.** Every refusal has the same status and body, and every response is padded to the floor that `/access/start` uses.
- **Destination.** With a valid form nonce the route returns that authorization's consent step. With an expired authorization it returns the expired-request page. Without a nonce it returns Home.

## Risks

- A person can still be talked into reading their code to someone else. The email says never to share it.
- Six digits with five tries per email and 20 failures per account a day bound a targeted guess to about 7,300 tries a year, roughly a 0.7% chance.

## Why

People connect Evermatter Cloud from apps that sign in inside their own browser window: assistant apps, mobile apps and desktop apps. Sign-in is link-only today. The emailed link opens in the person's default browser, which gets the session, while the app's window never does. The app's connection therefore never completes.

## What Changes

- The owner sign-in email carries a six-digit code next to the link. The code is derived from the link's token, so the link and the code are one credential.
- The waiting sign-in page accepts the code. A correct code signs in the window that requested the email and continues to the waiting app's consent step.
- A code works only in the browser that requested it, allows five tries per email, and draws on a daily failure budget per account. When the budget is spent, the link still works.
- A link opened in another browser keeps today's behaviour and tells the person to type the code in the app's window.

## Capabilities

### Modified Capabilities

- `exomem-hosted-access`: adds the sign-in code requirement.

## Impact

- One nullable column on `exomem_access_tokens` (`code_attempts`).
- New route `POST /api/exomem/access/magic-link/code`.
- The sign-in email, the waiting step of sign-in, and the other-browser link page change their text.
- Start, waitlist and invitation emails carry no code yet.

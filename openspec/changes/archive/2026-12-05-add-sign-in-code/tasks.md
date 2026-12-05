## 1. Sign-in code

- [x] 1.1 Derive the code from the link token and add `code_attempts` (migration 0106)
- [x] 1.2 Add `POST /api/exomem/access/magic-link/code` with the try cap, account budget, uniform refusal and destination rules
- [x] 1.3 Show the code in the sign-in email and add the code field to both waiting steps
- [x] 1.4 Prove the cap, budget, browser binding and supersede in Postgres integration tests, and the app journey in the journey suite

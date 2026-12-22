# Password reset test plan

Tests: `tests/auth/password-reset.spec.ts`, plus the enumeration check in `tests/auth/security.spec.ts`.
Pages: `/forgot-password` and `/reset-password?token=<token>` in `app/src/app/(auth)/`.

## Expected behavior

- **Request:** submit stays disabled until an email is entered. A successful request shows the same `Check your email` whether or not the account exists. A rate limit or CAPTCHA failure shows an error. The link expires in 1 hour.
- **Rate limit:** 3 requests per 15 minutes, per email or IP (`checkPasswordResetRateLimit`).
- **Reset:** a missing token shows an error at once. An invalid or expired token fails on submit.
- **Password:** at least 8 characters with a lowercase letter, an uppercase letter and a number; both fields must match.
- **Success:** a confirmation, then `/sign-in` after about 3 seconds.

## Coverage

| ID | What the test verifies |
|----|------------------------|
| `AUTH-009` | The request form loads and a request can be sent. The success check also matches the submit button, so it does not prove the confirmation appears |
| `AUTH-010` | Unknown and missing tokens are rejected |
| (no ID) | Empty and malformed emails, mismatched and weak passwords, the link back to sign-in |

Not covered: a complete reset with a delivered token (no mailbox in the suite), a real token after it expires (the "expired" test sends an unknown one), and the rate limit itself.

## Selectors

| Page | Element | Selector |
|------|---------|----------|
| Forgot | Email, submit, error, success | `forgot-password-email-input`, `-submit`, `-error`, `-success` (test ids) |
| Forgot | Back link | `back-to-signin-link` (test id) |
| Reset | Password, confirmation | `#password`, `#confirmPassword` (no test ids) |

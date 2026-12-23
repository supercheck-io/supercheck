# Sign-in test plan

Tests: `tests/auth/sign-in.spec.ts`. UI: `app/src/components/auth/login-form.tsx`.

## Expected behavior

- Email and password always work. GitHub and Google buttons show when the provider is enabled and the flow is not invite-restricted.
- An invitation can prefill and lock the email field, and offers `Create account` back to `/sign-up?invite=<token>`.
- A wrong password and an unknown email give the same generic failure. The text can also be a lockout or rate-limit message, so tests must accept either.

## Lockout

`/api/auth/sign-in/check` runs before each attempt (`app/src/lib/security/login-lockout.ts`). It tracks the client IP and the email plus IP pair. There is no email-only lock, so knowing an address cannot lock its owner out. A lockout answers 429 with one generic message. How the IP is found: `docs/security/auth-lockout-and-client-ip.md`.

| Failed attempts | Lockout |
|-----------------|---------|
| 5 | 30 s |
| 10 | 5 min |
| 15 | 15 min |
| 20 | 1 h |

## Coverage

| ID | What the test verifies |
|----|------------------------|
| `AUTH-004` | Valid credentials leave `/sign-in` |
| `AUTH-018` | Sign out from the user menu, after which protected routes redirect to `/sign-in` |
| `AUTH-005`, `006` | A wrong password and an unknown email show a generic or lockout message |
| (no ID) | Empty and malformed fields, OAuth buttons, the forgot-password link |

Keep successful sign-ins ahead of deliberate failures, so the IP rate limit cannot hide them.

## Selectors

Test ids: `login-email-input`, `login-password-input`, `login-submit-button`, `login-error-message`, `login-forgot-password-link`, `login-github-button`, `login-google-button`, `last-used-badge`, `email-verified-alert`.

# Auth security test plan

Tests: `tests/auth/security.spec.ts`. This records automated coverage; it is not a security certification.

## Coverage

| ID | What the test verifies |
|----|------------------------|
| `AUTH-043` | XSS payloads in the sign-in and forgot-password forms do not execute |
| `AUTH-044` | A direct sign-in POST is handled safely, and a signed-out cross-origin API call gets 401. It does not assert one CSRF status code |
| `AUTH-047` to `050` | One test: login issues a new session cookie that is `HttpOnly`, `Secure` on HTTPS, and `SameSite` `Strict` or `Lax` |
| (no ID) | Sign-in errors are the same for known and unknown accounts. A reset request for an unknown email does not say so; it is not compared with a known account |
| (no ID) | SQL injection strings and oversized input do not break the form |
| (no ID) | Clearing the session cookies ends access. The sign-out button is `AUTH-018` in `sign-in.spec.ts` |

Route protection (`AUTH-042`) is in [rbac.md](rbac.md), and lockout rules are in [sign-in.md](sign-in.md).

## Not covered here

- Lockout thresholds have no browser test (unit tests: `app/src/lib/security/login-lockout.spec.ts`).
- Review by hand: invitation and reset emails leak nothing sensitive, logs hold no passwords, reset tokens or API keys, and users cannot raise their own role.

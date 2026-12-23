# Sign-up test plan

Tests: `tests/auth/sign-up.spec.ts`. UI: `app/src/app/(auth)/sign-up/page.tsx`, `app/src/components/auth/signup-form.tsx`. Hosting mode comes from `/api/config/app`.

## Expected behavior

| Case | Cloud | Self-hosted |
|------|-------|-------------|
| `/sign-up`, no invitation | Redirects to `/sign-in`, where new users start with GitHub or Google | Open registration, or a redirect to `/sign-in` with `SIGNUP_ENABLED=false` |
| `/sign-up?invite=<token>` | Join form | Join form |
| Invalid invitation | Redirects to `/sign-in` | Falls back to open `/sign-up` |

The join form shows `Join <organization>`, fills in and locks the invited email, and submits with `Create account & join`.

## Coverage

| ID | What the test verifies |
|----|------------------------|
| `AUTH-001` | `/sign-up` without an invitation follows the hosting mode |
| `AUTH-002`, `014` | GitHub and Google buttons on `/sign-in` when enabled |
| (no ID) | Invalid invitation fallback, page branding |

Not covered: a complete invitation sign-up (`AUTH-003`), which would send a real email, the CAPTCHA, and a failed OAuth sign-in (the test only opens `/sign-in?error=...`).

## Selectors

- Fields: `#name`, `#email` (test id `signup-email-input`), `#password`; submit is `button[type="submit"]`.
- Invitation banner: test id `invite-banner`.
- OAuth buttons: see [sign-in.md](sign-in.md).

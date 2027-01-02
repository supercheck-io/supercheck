---
name: supercheck-security-auth
description: Work on Supercheck authentication, RBAC and permission checks, tenant isolation and cross-organization or cross-project leaks, sessions, API, CLI and trigger keys, CLI device login, invitations, project membership, project variables, OAuth, super-admin and impersonation behavior, SSRF, or security-sensitive routes.
---

# Supercheck security and authentication

```mermaid
flowchart LR
  REQ[Cookie or bearer request] --> AUTH[Resolve identity]
  AUTH --> SCOPE[Resolve organization/project]
  SCOPE --> RBAC{Authorize exact action}
  RBAC -->|allow| VALIDATE[Validate input]
  VALIDATE --> QUERY[Scoped operation]
  RBAC -->|deny| DENY[401 or 403]
```

## Start here

| File | Why |
|---|---|
| `app/src/lib/auth-context.ts` | `requireAuthContext()` resolves cookie or bearer identity plus organization/project; `AuthError`, `authErrorStatus()` give the 401/403 split |
| `app/src/lib/rbac/middleware.ts` | `hasPermissionForUser` (bearer-safe), `hasPermission` (session-only), `requirePermission`, `withProjectPermission`, `requireSuperAdmin` |
| `app/src/lib/rbac/permissions-client.ts` | Source of truth for resources, actions, and `Role` (`permissions.ts` mirrors it for Better Auth type inference) |
| `app/src/lib/security/` | `api-key-hash.ts` (token types and formats), `secret-crypto.ts`, `same-origin.ts`, `credential-owner.ts` |
| `app/src/app/api/jobs/route.ts` | Reference dual cookie/bearer route |

## Authentication

- Better Auth owns browser sessions, users, organizations, and membership. Do not add NextAuth patterns.
- Browser routes may use session cookies. CLI and API-key routes require bearer-compatible auth context.
- Never use a cookie-only permission helper in an API route that supports CLI bearer tokens: `hasPermission` and `requireProjectContext` read session state; use `requireAuthContext` with `hasPermissionForUser`.
- Permission checks use the effective (impersonated) user, not the admin who started impersonation. Credential-minting and similar sensitive actions must refuse under impersonation (`isImpersonatedSession` in `rbac/middleware.ts`), including revealing a secret value (403, audited as `secret_decrypt_impersonation_blocked`).
- A role read before a transaction can be gone by the write. Changes to members, and the start of an impersonation, read the caller's own access, and for member changes their suspension, again inside it with `for("share")`, after the lock on the person they change (`stillHasRole`, `stillManagesMembers`, `admin/users/[id]`). `watchAccess` locks both people's rows in one order first, so two admins who change each other do not deadlock.
- The worker's own error can name internal infrastructure. Before a Cloud user or an AI provider sees it, a run's `errorDetails` goes through `publicRunFailureReason` and a k6 console log through `publicConsoleLog` (`lib/run-failure-reason.ts`).
- Credentials whose owning user is suspended or gone must be rejected (`isCredentialOwnerActive`).
- Return `401` when identity is absent/invalid and `403` when an authenticated identity lacks permission.
- Permission failures from `AuthError` return `403`, never a hard-coded `401`. Status page unsubscribe links are signed tokens only (the legacy `unsubscribe_token` column was dropped in 0056) and subscriber webhook secrets exist only encrypted (`webhook_secret_encrypted`).
- An authenticator code is accepted once: `claimTotpCode` in `app/src/lib/auth/two-factor.ts` records the last accepted step on `two_factor.last_totp_step`. Any new check of an authenticator code must go through it, and a used code gets the same answer and attempt count as a wrong one.
- End a person's sessions with `sessionsHeldBy(userId)` (`app/src/lib/security/user-sessions.ts`), never by `session.userId` alone: a session that is impersonating carries the other user's id.
- Session cookies retain secure, HTTP-only, same-site, domain, expiration, revocation, and proxy-aware behavior.
- Mobile app sign-in (`app/src/lib/mobile/sign-in.ts`): the browser signs the person in, `/mobile/authorize` asks for consent and hands the app a single-use, two-minute code bound to a PKCE challenge; the app trades it for its own session, sent as a normal session cookie. Refused under impersonation. The phone (`mobile_devices`) cascades from that session, so every way of ending a session also stops its alerts. The session keeps the `created_at` of the browser session that approved it, so adding a phone never counts as a recent sign-in. The app's API routes are `app/src/app/api/mobile/` plus the routes the web uses, with the project in `x-project-id`.
- Deleting a user, by an administrator or by the person, goes through `deleteUserAccount` in `app/src/lib/deletion/user-account.ts`. A new column that references a user without a cascade must be handled there. A person cannot delete their own account while it holds the super admin role: check that with `holdsSuperAdminRole`, not `isSuperAdmin`, which is false on Cloud without two-factor.
- OAuth redirect URLs must exactly match provider configuration. GitHub applications require access to user email; Google requires configured consent and callback URLs. Apple needs all four `APPLE_*` settings (`app/src/lib/auth/apple-sign-in.ts`), an HTTPS domain, and answers with a cross-site form post.

## Roles, membership, and scope

- Read canonical resources, actions, and roles from `app/src/lib/rbac/permissions-client.ts`; never recreate role strings or a third permission matrix. When adding a resource or action, update `permissions-client.ts` and its mirror in `permissions.ts` together.
- Resolve tenant context before data access. IDs supplied by clients are selectors, not proof of ownership.
- Organization resources scope to the authenticated organization. Project resources additionally verify project ownership/membership.
- By-id monitor and run pages and APIs serve only the caller's active project (a CLI token's own project) and answer `404` for another project's resource, so an id in another project or organization is indistinguishable from a missing one. `requireProjectContext()` throws `ProjectAccessDeniedError` (`code: PROJECT_ACCESS_DENIED`) for a project the caller may not use; `authErrorStatus()` maps that code to `403`.
- Project admins/editors require the applicable project membership relationship. Organization-wide privileges apply only through central RBAC rules.
- Invitations validate organization/project, role eligibility, normalized email, expiry, reuse/acceptance state, and inviter authority. Acceptance re-checks under a share lock that the inviter is still `org_owner` or `org_admin`, and refuses a `super_admin` with the generic `INVITE_ALREADY_USED` error; removing, demoting or leaving cancels the inviter's pending invitations (`cancel-pending-invites.ts`). It assigns the invited projects that are still active, locked `FOR SHARE` against a deletion in progress; a project of another organization refuses the whole invitation. The invite route must not reveal whether an address belongs to a platform administrator.
- `org_owner` is never assigned by invitation or member update. It moves only through `transferOwnership` (`app/src/lib/services/transfer-ownership.ts`), which makes the previous owner an `org_admin` in the same transaction, so a transfer never leaves the organization without an owner or with two; keep role changes, leaving and account deletion serialized with it. In the API, `memberId` is the user ID.
- Super-admin routes require explicit global-admin authorization and must not reuse ordinary tenant authorization as a shortcut.
- Security, membership, secret, administration, and billing mutations produce redacted audit events.

## API and trigger keys

- CLI/session API tokens (`sck_live_`/`sck_test_`) and job trigger keys (`sck_trigger_`, plus legacy `job_` formats) are different credential classes. Validate type, prefix/current format, expiry, enabled state, scope, and allowed operation.
- Removal and leaving go through `revokeMemberKeys` (`app/src/lib/security/disable-trigger-keys.ts`): it deletes the person's CLI tokens, approved device logins and MCP consents and tokens of that organization, so a new invitation does not bring them back, and disables their trigger keys. Recorder keys stay, because they belong to the person, not to one organization.
- Store credential material according to the current one-time-display/hash design; never make plaintext recoverable through list/get APIs.
- Token lists expose safe metadata only. Creation returns a plaintext token only at the intended one-time boundary.
- Rate-limit authentication and credential-sensitive endpoints and return useful retry metadata where supported. The invite and API-key verification limiters fail closed: Redis down or slow (`withRedisDeadline`) returns `503` with `Retry-After`, never allows the request. AI analysis routes (job, k6, monitor) need `update` permission like AI fix, because they spend credits. Better Auth's own limiter stores counters in Redis (`lib/auth/better-auth-rate-limit.ts`, fails open) and keys on `getClientIP()`: every Better Auth route handler must pass the request through `withAuthClientIp`, which is the only source of the IP header Better Auth trusts.
- Do not put tokens in repository config, URLs, logs, analytics, error messages, queue payloads, or client persistence beyond the intended secure store.

## Project variables and encryption

- Encrypt secret values server-side with the current scoped encryption context (`SECRET_ENCRYPTION_KEY` with HKDF-derived per-context keys). Each envelope records a key id (`kid`, inside the payload); decrypt accepts the current key and one previous key, supplied as `NEW,OLD` in the same variable. Ciphertexts without a `kid` predate key ids and are tried against each configured key. `app/src/lib/security/secret-crypto.ts` and `worker/src/common/security/secret-crypto.ts` must stay in step. `reencryptSecret` rewrites an envelope under the current key; no batch script exists yet.
- An edit of a variable reads the row `FOR UPDATE` and decides from that row, in the transaction that writes it. Deciding from an earlier read can store a new value as plain text in a variable that another edit just made secret.
- List/read APIs return redacted metadata for secrets. Decryption occurs only immediately before authorized isolated execution.
- Never enqueue decrypted variables or persist them in capacity/job payloads.
- File variables use the supported upload path and size/type controls. They are not serialized into CLI config.
- Playwright and k6 variable/file semantics differ. In k6, `readFile()` is unsupported; use `open(getFile('KEY'))` during init.
- Redact resolved secret values from stdout, stderr, execution logs, notifications, traces, and error objects. Run console text goes through `redactConsoleText` (stored) or `createSecretStream` (live) in `worker/src/common/utils/secret-stream.ts`: both use the same masker, so they cannot differ. It looks past at most 128 characters of escape codes in a row, which bounds what live output holds back. Report files go through `scrubSecretsFromReportDir`, which also finds secrets with escape codes inside them.

## Input, browser, and network security

- Use shared Zod schemas and size/shape bounds for all untrusted data.
- A pattern run on text from a customer, a script or an AI answer must take linear time, because one slow match blocks the process for everyone. Avoid two ways to read the same blanks (`\s*;?\s*`), a leading `\s*` without `(?<!\s)`, and `start[\s\S]*?end` on text where `end` may be missing. Add a test with 50,000 repeats of the start.
- User-controlled outbound URLs use the pinned-public-fetch/SSRF policy. Validate protocol, resolution, every redirect, and final connection target; block private/reserved ranges and metadata endpoints, including IPv4/IPv6 transition forms. There is no single helper; reuse the one for your layer:
  - Worker probes and requests: `worker/src/common/utils/pinned-public-fetch.ts` (`fetchPublicEndpoint`), `pinned-monitor-request.ts`, `pinned-lookup.ts`.
  - App AI SRE connectors: `app/src/lib/sre/connectors/pinned-fetch.ts`, `pinned-lookup.ts`, `endpoint-policy.ts`.
  - App configuration-time URL checks: `app/src/lib/url-validator.ts` (shape and host only, no DNS pinning; pair it with execution-time pinning).
- Browser messages require `event.source`, exact parsed origin, allowed protocol/hostname, and schema-valid payloads. Use exact `targetOrigin`, never `*`, for privileged communication.
- Preserve CSRF, CSP, origin, proxy-header, upload, and response-field allowlisting protections.
- Provider/webhook signatures are verified before parsing side effects; webhook processing is idempotent and tenant-bound.

## Required negative tests

- Cross-organization and cross-project reads/writes.
- Cookie versus bearer callers for dual-auth routes.
- Wrong role/action, revoked/expired/wrong-type keys, reused invitations, and super-admin denial.
- Secret redaction in API output, logs, queues, and failures.
- SSRF through redirects, DNS rebinding, alternate IP forms, localhost/private/metadata targets.
- Forged browser origins/sources and malformed messages.

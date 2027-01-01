---
name: supercheck-integrations-extensions
description: Work on the Supercheck recorder extension and app bridge, Chrome or Edge publishing, Polar billing and entitlements, customer support chat, or other third-party integration boundaries.
---

# Supercheck integrations and extensions

## Recorder architecture

The recorder is an Apache-2.0 browser extension built from Playwright CRX and vendored Playwright source. Supercheck-specific app integration lets users record browser interactions and save generated Playwright tests.

```mermaid
sequenceDiagram
  participant App as Supercheck app
  participant Page as Trusted page API
  participant CS as Content script
  participant BG as Extension worker
  App->>Page: validated connection/recording request
  Page->>CS: exact-origin window message
  CS->>BG: validated extension message
  BG-->>CS: state or generated recording
  CS-->>Page: sender-bound response
  Page-->>App: validated result
```

### Source and build map

| Path | Responsibility |
|---|---|
| `recorder/src` | Playwright CRX library/client/server implementation |
| `recorder/playwright` | Vendored build-required Playwright source and licenses |
| `recorder/examples/recorder-crx` | Supercheck recorder extension |
| `recorder/examples/recorder-crx/src/supercheck` | App origin allowlist and message validation (`message-security.ts`), API client, config |
| `recorder/examples/todomvc-crx` | Library example |
| `recorder/tests` | Unit, extension, and browser suites |
| `app/src/components/recorder` | App UI and auto-connect bridge |
| `app/src/app/api/extension` | Extension-facing API; key lookup and revocation use a scoped direct query (`findEnabledExtensionKeys`) because Better Auth's `listApiKeys` caps unpaginated reads at 100 keys; keep it that way |
| `app/src/app/api/recordings` | Recording persistence API |

### Security contract

- The page bridge/content script accepts only `event.source === window`, parsed allowed origins, expected protocol/hostname, and schema-valid messages.
- Allow exactly the configured instance origin (localhost only when it is the configured instance URL) plus the pinned cloud origins; never arbitrary HTTP/HTTPS pages, wildcard subdomains, or a blanket localhost allowance.
- Use `window.location.origin` or another verified exact origin as `postMessage` target; never `*` for privileged data.
- Bind return/callback URLs to the verified sender origin and restrict navigated/recorded target protocols.
- Inject the page API only on trusted Supercheck pages. Do not add broad `externally_connectable` access.
- Keep extension permissions/host permissions minimal and validate all background/content/page boundaries independently.
- Retry only idempotent API methods and preserve authentication/error behavior without exposing tokens.

### Licensing and release

- Preserve `recorder/LICENSE`, `recorder/NOTICE`, `recorder/playwright/LICENSE`, `recorder/playwright/NOTICE`, and upstream file headers.
- Do not relicense Playwright-derived recorder files as AGPL. App, worker (including Private Agent mode), and docs remain AGPL-3.0-only. CLI releases from 0.3.1 are Apache-2.0.
- The vendored source must be enough for a clean reproducible build without another private checkout.
- Build lint, vendored bundles, generated types, CRX library, recorder/TodoMVC examples, and test extension.
- Unit security runs on PRs; the recorder browser suite runs weekly (Mondays 04:30 UTC) and on-demand as a release gate. Local browser fixture limitations must be disclosed; CI/Linux and manual installed-extension acceptance remain release gates.
- Chrome and Edge store descriptions/assets/certification are separate. Edge submission copy must not describe the product as a Chrome extension.
- Store publishing requires manual account/2FA/reviewer gates and uses canonical listing IDs/URLs from current public docs.

## Polar billing

```mermaid
flowchart LR
  ORG[Organization] --> CUSTOMER[Organization-scoped customer]
  CUSTOMER --> SUB[Subscription lifecycle]
  CHECKOUT[Checkout] --> SUB
  WEBHOOK[Verified webhook] --> LEDGER[Idempotent local state]
  USAGE[Durable usage event] --> PROVIDER[Polar meter/event]
  SUB --> ENT[Server-side entitlements]
```

- Polar customer identity is organization-scoped, using the current organization external identity. Never collapse multiple organizations under a user-scoped customer.
- Checkout and customer portal requests authenticate the user, resolve the organization, authorize billing management (normally organization owner), and use configured product/price references.
- Webhooks verify signatures, deduplicate by provider event identity, tolerate retries/reordering, and update local state transactionally/idempotently.
- Subscription status, plan, period, cancellation, and entitlement behavior come from durable server state synchronized from verified provider events.
- Entitlements and limits are enforced server-side. UI labels/buttons are not authorization.
- Usage is durably recorded server-side before or atomically with provider delivery and retried safely without duplicate billing.
- Subscription webhooks and reconciliation move the usage window (`organization.usage_period_start/end`) only through `subscriptionService.applyUsagePeriod`; `order.paid` is the one exception (below). A new period start resets the counters once. A past-due renewal keeps the counters and start (or sets the start when none is stored) and moves only the end, because the provider pauses the meter cycle until payment; recovery then resets once, which matches the provider invoicing the accrued usage and resetting its meters. A same-start date move also moves only the end, and never backwards. `order.paid` is not timestamp-ordered, so it resets only to a newer start, keeps a stored end that runs past that start (`resetUsageCountersWithDates(..., keepStoredEnd)`), and never resets while the organization is past due (the recovery event does).
- `POST /api/subscription/reconcile` is org-owner only, a no-op on self-hosted and rate limited. It binds a subscription tagged to the organization, or an untagged one only on a customer created for the organization (`external_id` `organization:<id>`), never an untagged one on a legacy or shared customer; the usage sync runs a priority pass for newly tagged unbound subscriptions, then a rotation over bound and never-bound customers (the priority pass is capped at 5 s so it cannot starve the rotation). A customer deleted at the provider answers 409 `billing_customer_removed`, unless the bound subscription is still readable (its cancellation is applied instead).
- Usage sent after its stamped period ended is moved into the next window and counted there when the renewal reset the counters, because the provider bills by receipt time. That covers usage recorded after the period ended (the renewal gap) and usage recorded inside the period but sent or settled after it closed (a busy period end, a run across it). It waits up to 24 h for the renewal (in-period usage: 24 h from the close) before it is parked for manual reconciliation. In-period usage the app already tried to send before the close, and worker receipts whose window changed before their period ended, are parked at once: they may already be billed in that period. A past-due window moves the event without counting it again.
- Pro member seats are subscription units that count total members (the included members cost nothing). `organization.member_units` mirrors the last value the provider reported; the subscription webhooks and reconciliation sync it, `null` means no seat count has been stored yet (rows before the column existed, a provider sync still pending, or a subscription without a seat price) and counts as the included members only; an ended or replaced subscription clears it. The seat route reads the provider's live seats before changing them, so a stale or `null` copy never decides a charge. `POST /api/billing/members` (org owner only; increases invoice the proration now, decreases prorate onto the next invoice; capped at `pro.maxTotalMembers`, which also sets Better Auth `membershipLimit`) is the only writer; keep the customer portal's own unit changes off. Every member-limit check uses `effectiveMemberLimit` from `app/src/lib/billing/member-seats.ts`.
- Use whole-cent currency arithmetic and explicit units. Never rely on floating-point money or silently mix credits/events/cents.
- Polling stops on success, terminal failure, cancellation/navigation, and timeout.
- Never automatically mutate live products/prices, attach overage prices, migrate customers, or make paid actions without explicit authorization and invoice/recovery analysis.
- Provider product IDs, prices, tax settings, limits, and UI are drift-prone; verify them in the provider environment.
- Overage caps: `billing_settings.spending_limit_source` is `plan_default` (hard stop at `plan_limits.default_spending_limit_cents`) or `custom` (the stored fields, possibly off). Resolve the enforced cap only with `resolveSpendingLimit` (`app/src/lib/billing/spending-limit.ts`; the worker copy must stay identical, a parity test checks it). A row with a stored cap but no `custom` marker counts as custom. Any cap edit makes the cap custom; `resetSpendingLimitToPlanDefault` hands it back.
- Sent alerts are remembered in `billing_settings.notifications_sent_this_period`: usage thresholds as positive keys, spending alerts as negative keys per cap. A period reset clears all of them; a switch between Plus and Pro (`updateSubscription`) clears only the usage keys, because the period and its usage stay and the allowances change. Recipients (app usage emails and the worker's hard-stop email) exclude suspended accounts.
- Workers can roll out before the app pod runs migrations. The worker reads new billing columns outside its Drizzle schema with a narrow `42703` fallback, so its other queries keep working; other errors fail closed.

### Billing acceptance

- Test organization isolation, shared-user/multiple-org customer identity, checkout, webhook replay/reordering, upgrade/downgrade, cancellation, expiry, recovery, portal, invoice, usage retries, and entitlement transitions.
- Automated/local tests do not replace sandbox/live provider acceptance and invoice inspection.

## Customer support chat and third parties

- Load support scripts only when configured; no consent-gate mechanism exists today.
- Keep tokens and identity-verification secrets server-side. Do not send tenant secrets, auth tokens, sensitive route data, or private incident content to chat by default.
- Polar is the only signature-verified inbound provider today; support-chat webhooks are not implemented. Apply signature verification, payload validation, rate limiting, and idempotency to any new callback.
- Provider plan, branding, pricing, privacy, and hosting claims change; verify current terms before product decisions.

## Verify

- Test every trust boundary and cross-tenant denial.
- Test provider retries, malformed/signed-invalid callbacks, cancellation, cleanup, and redaction.
- Separate source/unit evidence from browser store, provider account, invoice, and production acceptance.

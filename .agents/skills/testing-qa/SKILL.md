---
name: supercheck-testing-qa
description: Test or validate Supercheck changes, write or fix tests, or debug flaky ones, using package checks, Jest unit and DB-backed tests, Playwright UI/API E2E, recorder browser tests, contract tests, AI SRE acceptance, release evidence, and commit/merge readiness gates.
---

# Supercheck testing and quality assurance

```mermaid
flowchart LR
  STATIC[Typecheck and lint] --> UNIT[Unit tests]
  UNIT --> CONTRACT[Integration and contract tests]
  CONTRACT --> E2E[Browser E2E]
  E2E --> DEPLOY[Exact-SHA deployment]
  DEPLOY --> ACCEPT[Provider/manual acceptance]
```

## Package boundaries

- Run app commands from `app`, worker commands from `worker`, CLI commands from `cli`, recorder commands from `recorder`, and docs commands from `docs`.
- Inspect each package’s current scripts instead of assuming command names. As of this writing:

| Package | Typecheck | Lint | Unit | Other |
|---|---|---|---|---|
| `app` | `npx tsc --noEmit` (no script) | `npm run lint` | `npm test` | `npm run test:db`, `npm run build:webpack` |
| `worker` | `npx tsc --noEmit` | `npm run lint:check` (`lint` auto-fixes) | `npm test` | `npm run test:db` |
| `cli` | `npm run typecheck` | `npm run lint` | `npm test` | `npm run build`, `npm pack --dry-run` |
| `app/e2e` | `npx tsc --noEmit -p tsconfig.json` | | | `npx playwright test --list` |
| `docs` | `npm run typecheck` | `npm run lint` | `npm run test:openapi`, `npm run test:trial-docs` | `npm run build` |
| `recorder` | `npm run typecheck` | `npm run lint` | `npm run test:unit` | `npm run test:browser`, `npm run build` |
| `tools` | `npm run typecheck` | | `npm test` | `npm run size` |

- Unit tests are colocated `*.spec.ts(x)`. DB-backed suites are `*.db.spec.ts`, excluded from `npm test` and run by `npm run test:db` in each package (`app/jest.db.config.js` creates and drops a throwaway database; worker suites live in `worker/test/` with `worker/jest.db.config.js`; both need `TEST_DATABASE_URL`). A green `npm test` says nothing about them.
- Start with the narrowest test proving the changed behavior, then broaden based on blast radius.
- App/worker shared contracts require producer and consumer coverage. Schema changes require generated migration and schema-contract verification.
- CLI changes require typecheck, lint, Jest, build, and package-content validation.
- Recorder changes require unit/security tests, lint, vendored Playwright/CRX/example/test-extension builds, and browser suite acceptance.

## Test design

- Test observable behavior and invariants, not implementation wording.
- See a bug-fix test fail before trusting it (AGENTS.md, coverage rule 4). Commit the fix and its test first, so nothing can be lost. Then put only the source files back to the base revision (`git checkout <base> -- <files>`, and delete files the fix added), keep the new test, confirm it fails for the expected reason, and restore with `git checkout HEAD -- <files>`. Do not use `git stash`; it can carry unrelated work. A test that also passes on the old code is not regression coverage.
- For pure rules with a wide input range (limits, schedules, money, parsers, URL policy), add a property test with `fast-check` (an `app` devDependency only; ask before adding it to another package) (example: `app/src/lib/outbound-address-policy.fuzz.spec.ts`) next to a few literal cases.
- Include happy path, validation failure, authorization denial, tenant isolation, dependency failure, timeout/cancellation, retries/idempotency, and cleanup where applicable.
- Use deterministic clocks/IDs/providers where useful without bypassing production logic.
- Do not weaken assertions, add unconditional retries, inflate timeouts, or disable security controls merely to obtain green output.
- Browser tests cover routing, auth, focus/accessibility, streaming, extension messaging, and integrated user flows that lower-level tests cannot prove.

## Playwright E2E (`app/e2e`)

- Layout: `tests/<domain>/` (the configured `testDir`, including `tests/auth.setup.ts`), `fixtures/` (auth, roles, cleanup), `pages/` (page objects), `utils/` (`test-data.ts`, `api-auth.ts`, `hydration.ts`); `specs/` holds Markdown test plans, not code. Rules are in `app/e2e/COVERAGE.md`: no conditional passes, no dynamic skips counted as coverage, dedicated identities for destructive tests, retries off so flakes fail visibly.
- Authentication runs once in the setup project; reuse its storage state instead of logging in per test.
- Most flakes are hydration races: `page.goto` resolves before React hydrates and the first click is dropped. Call `waitForHydration(page)` from `utils/hydration.ts` before interacting; do not add sleeps or retries.
- Create required records in `beforeAll` through `utils/test-data.ts` and remove them in `afterAll`; never assume records exist.
- Cancellation and other async API contracts are eventually consistent; poll for the terminal state rather than asserting immediately.

## Evidence

- Record exact command, revision/worktree state, pass/fail/skip counts, relevant environment, and artifacts.
- A test that did not execute is not a pass. Classify application regression, fixture defect, sandbox/network limitation, browser/platform incompatibility, or external-account gate.
- Screenshots, traces, reports, and logs are evidence only when tied to the tested revision and scenario. A screenshot counts once you have opened and inspected it, not when the file exists.
- Evidence comes from runs after the last edit to the code or config the run covers. A result from an earlier revision, or CI from a previous push, does not count.
- End a completion report with what was checked, on what, and what was not checked, naming the command or environment that would settle each gap.
- Confirm generated outputs, reports, coverage, auth state, and temporary fixtures are ignored/removed before commit.

## AI SRE acceptance

- Use disposable non-production incidents, services, connectors, provider accounts, and scoped users.
- Prove RBAC and tenant denial before provider/tool execution.
- Cover streaming/persisted message identity, connector and private-agent behavior, cancellation, provider/tool failure, rate limits, durable usage, billing exactly-once behavior, and cleanup.
- Never use customer data/credentials, grant cluster-admin, disrupt production, exhaust quotas, or repeat a paid scenario with no new decision value.

## Readiness gates

```mermaid
flowchart TD
  REVIEW[Source and diff reviewed] --> TEST{Relevant local checks pass?}
  TEST -->|no| BLOCK[Not commit-ready]
  TEST -->|yes| STATE{No accidental or hidden files?}
  STATE -->|no| BLOCK
  STATE -->|yes| COMMIT[Commit-ready]
  COMMIT --> CI[Required CI]
  CI --> DEPLOY[Exact-SHA acceptance]
  DEPLOY --> GA[Merge/release-ready]
```

- Commit readiness requires reviewed changes, relevant local checks, docs/skill parity, clean diff checks, and disclosed test boundaries.
- Merge requires required CI and review policy.
- Release/GA additionally requires exact deployed SHA, migration health, zero unexpected acceptance failures, browser evidence, RBAC/flags, worker/control-plane observation, provider/billing acceptance where relevant, and fixture cleanup.

---
name: supercheck-platform-features
description: Work on the Supercheck CLI (commands, device login, JSON output), AI test repair and AI providers, realtime SSE streams, web playground, requirements, status pages and their uptime, tags, or their APIs and user workflows. For the MCP server use supercheck-mcp-server.
---

# Supercheck platform features

```mermaid
flowchart TD
  USER --> CLI[CLI and monitoring as code]
  USER --> WEB[Web app]
  WEB --> PLAY[Playground]
  WEB --> REQ[Requirements]
  WEB --> STATUS[Status pages]
  WEB --> AI[AI test repair]
  RUN[Executions] --> SSE[Realtime events]
  TAG[Tags] --> REQ
  TAG --> TEST[Test and monitor resources]
```

## CLI

- Source: `cli`; package: `@supercheck/cli`; binary: `supercheck`; license: Apache-2.0 (from 0.3.1); supported Node runtime begins at 20 unless package metadata changes.
- Config is declarative monitoring-as-code. Config loading validates schema and rejects embedded live/test/trigger token patterns, including legacy trigger formats.
- Secret variable values become environment references. The API never returns a stored secret, so `deploy` must never overwrite one with a config value that may be older: it sends the value only on create or when `isSecret` changes, and `diff`/`deploy` name the rest (`secretsNotCompared`); file variables are excluded from generated config and use supported multipart/dashboard paths.
- `diff`, `deploy --dry-run` and `deploy` run one shared preflight (`checkPlan` in `cli/src/commands/deploy.ts`, rules in `cli/src/utils/definition-problems.ts`) before any write; `validate` and `config validate` use its offline part. When a server write rule for monitors, jobs or notification providers changes, update the CLI rule too, and never make it stricter than the server's: that would block a deploy that works.
- Authentication storage uses the local `conf` store (static obfuscation key—not encryption); prefer `SUPERCHECK_TOKEN` from a secret store in CI, and never print tokens.
- Preserve interactive and non-interactive behavior for every registered command. The source of truth is the `addCommand` list in `cli/src/bin/supercheck.ts` (commands live in `cli/src/commands/`); read it rather than relying on a copied list. Aliases include `incident`/`incidents`, `service`/`services`, `alert`/`alerts`, `notification`/`notifications`.
- `--json` mode is enforced centrally in `cli/src/bin/supercheck.ts` (`exitOverride`, a `postAction` hook that emits a success object when a command printed nothing); new commands must not bypass it.
- `login --json` prints the device URL and code and returns immediately; the approval UI lives in `app/src/app/(device)/device/`.
- Resource kinds in config: monitors (with `tags`), tests (`@title`/`@priority`/`@tags` file annotations), jobs (no `tags`), `requirements[]`, `statusPages[]` (settings, branding, notifications, components), `onCallSchedules[]` and `escalationPolicies[]` (on-call), notification providers, variables, tags. `pull`, `diff`, `deploy` and `destroy` cover the on-call kinds only when the config has the key; schedules are shared by the organization, so `deploy --delete` and `destroy` never delete a schedule and `pull` writes the schedules this project's policies use. Schedule and channel steps take a config name or UUID, people are UUIDs from `supercheck on-call people`, and `serviceIds` are UUIDs. Cover and paged severities stay with `supercheck on-call cover` and `supercheck on-call severities`; `requirement` (alias `requirements`) is the imperative command group. Keep schema (`cli/src/config/schema.ts`), `cli/src/utils/resources.ts`, `reconcile.ts`, `status-pages.ts`, docs (`docs/content/docs/cli`), `cli/CHANGELOG.md` and the bundled guides in `cli/src/commands/skills.ts` in step.
- On-call source: `app/src/lib/on-call/` (`engine.ts`, `manage.ts`, `page-send.ts`, `rotation.ts`, `schedule-use.ts`), schema `app/src/db/schema/on-call.ts`, routes `/api/on-call/*` and `/api/sre/incidents/[id]/paging`, CLI `cli/src/commands/on-call.ts`, MCP tools `get_on_call`, `get_incident_paging`, `escalate_incident`, `pass_incident_page` and `add_on_call_cover`. Schedules belong to the organization (`on_call_schedules` has no project) and every project can use one; `schedule-use.ts` finds the projects that use a schedule. `organization.on_call_page_severities` is the default and `notification_policies.page_severities` null means the default; schedule writes and default severities go through `canManageSchedules` in `app/src/lib/on-call/manage.ts`.
- Escalation engine: pages leave through `engine.ts` with one `on_call_deliveries` row per page; a service or project with no escalation policy opens no run, so existing notification behavior stays.
- Config semantics: omitted optional fields (requirement `tags`/`tests`, status page `notifications` flags, test annotations) leave the remote value alone and `[]` clears; tag names compare case-insensitively; status page `subdomain` is read-only (pulled, never sent), `address` is the chosen name and is sent; remote-only status page components are removed only with `deploy --delete`. A server without the write APIs must fail before any write with a clear message.
- AI SRE CLI contracts are `incident list/get/timeline/assign/unassign/ack/resolve` (`list --assignee me|unassigned|<id>`; `assign --user <id|me> [--commander]`), `sre triage/investigate/status/ask/brief`, and read-only `service list/get/health/dependencies`. Use `/api/sre/*` routes with unified CLI-token/session authentication; never call browser-only server actions from the CLI.
- Keep AI SRE tenant scope and RBAC server-side: incident reads need `sre_incident:view`, assign, acknowledge and resolve need `sre_incident:update`, investigations need both incident and investigation `investigate`, service reads need `sre_service:view`, and live connector tools additionally need `sre_connector:investigate`.
- Treat deep investigation as asynchronous HTTP 202 acceptance. Do not describe it as streaming; stream Copilot chat and evidence briefs only. In JSON mode emit NDJSON for streams, enforce bounded event buffers and idle timeout, support Ctrl-C, and never retry side-effecting POST requests after uncertain completion.
- Require confirmation and a non-empty audited summary for incident resolution (`--summary`, `--comment` is an alias); `--force` is the automation escape hatch. Do not add runbook execution or private-agent startup until versioned server protocols, authorization, approvals, and operational safety contracts exist.
- Notification provider JSON uses `--payload` (`--data` alias); retain legacy `--config` compatibility and reject multiple simultaneous payload options.
- Human output goes to readable terminal streams; `--json` output must remain machine-parseable without progress/noise on stdout.
- Subprocess signal termination and command failures return nonzero status. Retry only idempotent network requests.
- Reusable CI distinguishes a job trigger key from the CLI token required for polling/waiting. Bind workflow inputs through environment variables/quoted arrays, not shell interpolation.
- Verify with typecheck, lint, all Jest suites, build, and `npm pack --dry-run`; inspect packaged files and executable entrypoint.

## Realtime SSE

- Authenticate and authorize private subscriptions before opening streams; bind each stream to the permitted tenant/resource/run.
- Use dedicated blocking Redis connections where QueueEvents is involved.
- Emit typed, bounded events and heartbeats; preserve event ordering/identity expected by clients.
- Close subscriptions, timers, listeners, and Redis resources on abort, completion, timeout, navigation, and errors.
- Reconnection/resubscription must not leak other resources or create duplicate UI state.
- `/api/test-status/events/[testId]` reconciles from persisted state: a run that ends `blocked`, `failed` or `error` with no report row closes the stream as failed (cancel, capacity rejection, orphan sweep emit no queue event); `queued` or `running` without a report keeps waiting. The event no longer carries `reportPath`.

## Requirements

- Requirements are traceability and coverage objects. They are never executed and do not own an independent pass/fail state.
- Coverage is derived from linked test executions and must remain explainable.
- Coverage is computed per test from `runs.metadata.testStatuses`, falling back to the run status when a run has none. For k6, require a matching run and test in `k6_performance_runs`. Runs tables show Triggered by as the job schedule (scheduled runs) or the key name and its owner (API runs).
- Requirement, document, test, and tag links are tenant-scoped and protected against cross-project IDOR.
- Browser requirements follow the recorder-first authoring path where applicable.
- REST: `app/src/app/api/requirements/**` (list/create, `[id]`, `[id]/tests`, `[id]/tags`, `export`). Shared logic lives in `app/src/lib/requirements/service.ts`, which dashboard server actions and REST both call; add behavior there, not in a route or action alone.
- AI requirement processing uses sanitized bounded content and validated structured output.

## Tags

- Tags are scoped by organization and project and use consistent normalization/color/uniqueness rules.
- Resource joins preserve tenant scope. Filtering semantics remain aligned across API, UI, CLI, and reports.
- Deletion checks all supported relationships and returns conflict when a tag is still in use if that is the current contract.

## Status pages

- Public status endpoints expose an explicit safe field allowlist; admin APIs require RBAC and ownership.
- Support public/private status, service associations, incidents/maintenance, branding policy, and verified custom domains according to current schema.
- Custom-domain verification and any outbound DNS/HTTP checks use hardened resolution and SSRF controls.
- Preserve cloud and self-hosted routing, CNAME guidance, TLS behavior, and branding configuration.
- Public subscribe (`app/src/actions/subscribe-to-status-page.ts`) is anonymous, so it is hardened: a 5-minute cooldown (one atomic UPDATE) on re-sending verification and on webhook re-subscribe. A never-verified webhook row gets a rotated secret; a verified or quarantined one keeps its own. Slack endpoints must be `https://hooks.slack.com`. An email subscription gets one reply (`EMAIL_REPLY`) whether the address is new, pending or confirmed, and the subscriber limit is checked before the lookup, so the reply does not say who is subscribed (its timing still can: the mail is sent before the reply). Refusals carry a stable `code` that the dialog translates; add a text in every language for a new one.
- Status page address: `subdomain` is generated and never changes; `address` is the name a person chose, unique across organizations. Both open the page. Build every public link with `getPublicStatusPageUrl`, which prefers a verified custom domain, then `address`. Rules are in `lib/status-pages/address.ts` (also used by `proxy.ts`), reserved names only in `reserved-addresses.ts`. Write `address` only through `claimAddress` in a transaction: a database trigger keeps a name that was given up for 30 days, and the claim checks that after its own write.
- Status page settings: the form sends only the fields that were changed, with the stored values it was loaded with (`expected`). `updateStatusPageSettings` compares them under a row lock and refuses with `stale`. `updated_at` is no use here: publishing, uploads and domain checks move it too.
- Uptime bars come from `buildUptimeDays` (`app/src/lib/status-page-uptime.ts`): check-based for components with linked monitors, otherwise timed from the status each update set (`incident_components.new_status`; major outage full, partial outage 30%).
- Component status ignores `pending` and `paused` monitors while others report (`calculateFromMonitors`); with none reporting, paused keeps the last known status. A component whose running monitors all missed three checks (at least 15 minutes; never-checked monitors age from creation) shows "No recent data" on the public page and badge (`app/src/lib/status-pages/stale-components.ts`), based on check times only, never on billing state.
- Posts that notify subscribers share one allowance per page, 20 per 10 minutes (`notifyLimitFailure` in `app/src/lib/status-page-incident-core.ts`):
  - **When to take it:** inside the transaction, after the checks that can refuse the post and before the first write. Answer 429 when it is spent and 503 when the limiter is unavailable. Declaring an incident with a notifying post takes it before the incident is saved. `refundNotifyAllowance` gives back a charge for a post that was not made.
  - **Maintenance:** creating a window with notices on, turning them on later, or moving a post into Scheduled whose start or end notice is on takes one.
  - **Not counted:** automatic notices, and the recovery notice of an automatic incident that deleting its component ends.
  - **Tests:** DB specs that reach it must stub `@/lib/api-key-rate-limiter`, or they open a real Redis connection and never exit.
- Resolving an SRE incident posts to its linked status pages only when asked (`publishToStatusPages`, `publishSreResolutionToStatusPages`). Each open post is resolved, without the subscriber notice when the allowance is spent or cannot be checked. A post that could not be made comes back as a warning, never as a failed resolve. A manual resolution that asks to notify gets the 429 or 503 before anything is saved.
- REST writes: `POST /api/status-pages`, `PUT /api/status-pages/[id]`, and `[id]/components` (+ `[componentId]`). Shared logic lives in `app/src/lib/status-pages/service.ts`, called by both dashboard actions and REST. Monitor tags: `app/src/app/api/monitors/[id]/tags/route.ts`. Public/CLI contract changes also need `docs/openapi.json` and the CLI updated.

## AI test repair and providers

- Sanitize scripts, errors, logs, and user instructions before model use; defend against prompt injection and secret inclusion.
- Keep provider credentials server-side and separate provider namespaces from storage credentials (notably Bedrock AWS versus S3/R2).
- Validate generated code/patch structure and run it only through normal script validation and isolated execution.
- Apply timeout, cancellation, retry, usage accounting, configured provider/model selection, and safe error behavior across supported providers.

## Web playground

- Playground execution is untrusted and ephemeral: enforce strict resource/time limits, isolation, rate limits, result bounds, and short retention.
- It must not bypass normal script validation, SSRF policy, capacity controls, or secret boundaries.
- Preserve zero-install UX while keeping durable project resources separate from temporary runs.

## Verify

- Test tenant/RBAC denial and malformed input for every feature API.
- Test SSE disconnect cleanup and cross-tenant isolation.
- Test CLI compatibility and JSON output as public contracts.
- Use browser tests for recorder-first, status-domain, and realtime UI behavior that unit tests cannot prove.

---
name: supercheck-sre-operations
description: Work on Supercheck AI SRE agents, incidents and investigations, services, connectors, private agents, tool execution, resilience, memory/performance, environment configuration and feature flags, self-hosting with Docker Compose or k3s, CI/CD, or release management.
---

# Supercheck SRE operations

## AI SRE architecture

```mermaid
flowchart LR
  SIGNAL[Monitor and telemetry signals] --> INCIDENT[Incident]
  INCIDENT --> ORCH[AI SRE orchestrator]
  ORCH --> AGENT[Specialized agents]
  AGENT --> TOOLS[Scoped evidence tools]
  TOOLS --> BRIEF[Evidence and diagnosis]
  BRIEF --> HUMAN{Authorization gate}
  HUMAN -->|approved| MUTATE[Bounded action]
```

- AI SRE source is split between `app/src/sre`, `app/src/lib/sre`, API routes, components, and matching worker schema/types.
- Incidents, services, connectors, private agents, conversations, messages, evidence, tool calls, and usage remain scoped to their owning organization/project.
- Authorization is enforced server-side for every tool call and persisted resource. Model instructions and UI visibility are not authorization.
- `SRE_ENABLED` (default on) alone makes monitor and job alerts open incidents; `SRE_ENABLED=false` disables all SRE work. `SRE_AUTOMATION_ENABLED=true|1` gates only the AI triage step on top of that, and only the app reads it; the worker reads `SRE_ENABLED` only.
- Prefer read-only evidence gathering. Mutations require explicit user authority, least-privilege credentials, bounded targets, audit records, and observable outcomes.
- Kubernetes access uses namespace-scoped service accounts and allowed resources/actions; never grant `cluster-admin`.
- Preserve stable assistant/user message identity through streaming, persistence, polling/reconciliation, retries, and reloads.
- Incident lifecycle (assign, unassign, acknowledge, commander, resolve) is in `app/src/actions/sre-incident-lifecycle.ts` and `/api/sre/incidents/{id}/assign|acknowledge|resolve`, all gated by `sre_incident:update`. Resolve needs a summary (max 2000 characters); assignees must be org owner/admin or project admin/editor. Incident notifications use a fixed body and never include AI text or raw evidence.
- Alert to incident: the worker queues each sent or failed (not pending) alert on `sre-alert-triage` (Bull dashboard label "Incident Events").
  - **Job:** opens or resolves the incident, then starts AI triage in the background; it waits for admission and billing only (a 402 or 409 is a logged skip). When the organization's AI run cap is full the job is delayed (60 s steps, up to 30 min). `stale-run-recovery.ts` fails a run that never settles.
  - **Recovery:** the enqueue is retried in place (250 ms, 1 s) and its failure never suppresses the user's recovery alert.
  - **Grouping:** `app/src/sre/lib/background-alert-triage.ts` opens one incident per source (monitor or job), joins later failures via `sre_incident_alerts`, and titles it `<target>: <alert type>` (`app/src/lib/sre/alert-labels.ts`).
  - **Per check:** `alertConfig` has `incidentEnabled` (default on), `incidentSeverity` (`auto` or `sev1`-`sev4`) and `autoResolveIncident` (default on).
- Auto-resolve: when a check recovers and `autoResolveIncident` is on, an unacknowledged auto-opened incident resolves even if recovery alerts are off or no channel is notified; an acknowledged one stays open with a note. A new failure within 30 minutes (`INCIDENT_REOPEN_WINDOW_MS` in `app/src/lib/sre/incident-lifecycle.ts`) reopens it. An incident a person reopened (`reopened_at` set, `alert_count` 0) ends only on a recovery later than the reopen (`recoveryInCurrentOpenPeriod`, used by `applySourceRecovery` and the sweep). The unacknowledged-incident reminder (`app/src/lib/sre/incident-renotify.ts`) counts from `sre_incidents.reopened_at` when set, else `created_at`.
- Incident sweep (`app/src/sre/lib/incident-sweep.ts`, the 60 s job of the `sre-incident-renotify` queue): behind `SRE_ENABLED`, under one transaction advisory lock so a second replica skips the tick, at most 25 monitor sources and 25 job sources for recovery and 25 incidents for re-triage per tick, each branch with half of a 60 s budget. (a) Recovery reconcile resolves open, unacknowledged, automatically created incidents (trigger source monitor/job, same org/project) whose source recovered after the incident's `last_alert_at` through `handleSourceRecovery` with a deterministic `...:sweep` discriminator. It respects `autoResolveIncident: false` and dates recovery to the pass or cycle that reached `recoveryThreshold` after failure. It recovers a lost `sourceRecovery` enqueue. (c) Unsignalled failures (`openUnsignalledFailures`, 25 per tick) queue a `sourceFailure` (worker job id, firedAt = `last_check_at`, after a 30 s grace) for a down monitor whose outage used an alert window (multi-location counters when several locations are configured or the latest cycle has several regions) and has no incident since it began; an open incident of a continuing outage gets one repeat a day so the recovery reconcile window still covers it, and outages older than 2 days are never backfilled; a failure relayed in the last 5 minutes is left to its own job. (d) Control-plane relay (`relayControlPlaneSignals` in `control-plane-signal-relay.ts`, runs before (c), 200 per tick) queues the unprocessed `monitor_incident_signals` rows of the last 2 days in order, with the worker's job ids, and stamps `processed_at` after queueing; it stops at the first error so a recovery never overtakes its failure. monitor-control writes those rows because it has no queue access. (b) Re-triage (the project auto-investigate policy can retry even with `SRE_AUTOMATION_ENABLED` off; the daily token cap applies either way) calls `startAutomaticIncidentTriage` (the shared gated tail of the alert job: auto-investigate policy, `SRE_AUTOMATION_ENABLED`, AI config, billing, org run cap) for an open incident under 2 days old whose only `origin = 'auto'` run failed with `errorCode: stale_run` (a dead `running` run is failed first); the one-automatic-run count is the durable once-only guard. Candidate queries use existing indexes (`sre_incidents_active_status_idx`, `sre_investigation_runs_incident_id_idx`, `runs_job_status_idx`).
- Incident emails go to participants (assignee, commander, and the previous assignee on reassign) through `notifyIncidentEvent` in `app/src/lib/sre/incident-notifier.ts`: never to the actor, only to users `listAssignableUsers` still returns, and recovered/reopened at most once per person per 10 minutes. Channels skip `recovered` and automatic `resolved`/`reopened`, because the worker already posted them. Each `sre_incident_alerts` row snapshots the alert (`alert_title`, `alert_description`, `alert_severity`, `alert_fired_at`, migration 0046); read it through `linkedAlertFields` in `app/src/lib/sre/incident-alert-snapshot.ts`, because the shared `sre_alert_events` row is refreshed by later failures.
- Watchers (`sre_incident_watchers`, `app/src/lib/sre/incident-watchers.ts`) get incident emails like participants; a read-only viewer may watch. The per-project Default notification policy (`notification_policies`, `app/src/lib/sre/notification-policy.ts`, `app/src/actions/notification-policy.ts`) sets channels, service-owner email on SEV1-2 and one re-notify of an unacknowledged incident (`sre_incidents.renotified_at`, scheduler in `app/src/lib/sre/incident-renotify.ts`).
- Reminders and escalation (`app/src/lib/sre/incident-renotify.ts`) run on a plain 60 s timer in every app replica, started in `instrumentation.ts` before anything that waits for Redis, and need only Postgres. A claim holds one incident for 5 minutes in `renotify_retry_at` or `escalate_retry_at` and counts an attempt; `renotified_at` and `escalated_at` are written only after the send, and only in the same open period. So a crash repeats a page (at most five attempts) instead of losing it: keep that order, and keep the claim's `LIMIT 1` in a CTE (as a subquery in `FROM` it can claim every due incident). Reminders are capped at 30 per organization per hour, escalations are not. While Redis is away each replica counts the cap for itself. Incidents of a soft-deleted project are not claimed. An email counts as failed only when no address accepted it, because a failed page goes to every address again. Every awaited Redis call on this path needs `withRedisDeadline`; the releases after a failed send are not awaited, so they run once Redis is back.
- On-call (beta) lives in `app/src/lib/on-call/` (`engine.ts`, `manage.ts`, `page-send.ts`, `load-rotation.ts`, `rotation.ts`, `still-needed.ts`, `health.ts` for the `onCall` part of `/api/health`: `degraded` when paging is over 5 minutes late, never `unhealthy`), schema `app/src/db/schema/on-call.ts`, routes `app/src/app/api/on-call/*` and `/api/sre/incidents/[id]/paging`, CLI `cli/src/commands/on-call.ts`, and MCP tools `get_on_call`, `get_incident_paging`, `escalate_incident`, `pass_incident_page` and `add_on_call_cover`. It is off until Super Admin sets `organization.on_call_enabled_at` (`app/src/app/api/admin/organizations/[id]/route.ts`); until then the routes return 404, and turning it off ends pages in progress.
- The escalation engine (`engine.ts`, 15 s tick in every app replica, Postgres only) opens one `on_call_runs` row per incident open period and writes one `on_call_deliveries` row per page (`page-send.ts`). Steps run in policy order after `waitMinutes` from when the previous page was sent, repeat `repeatCount` times, then email project admins; maintenance windows and switched-off checks (`incidentChecksSwitchedOff`) hold paging and acknowledge/resolve stops it. `still-needed.ts` cancels a page whose incident was acknowledged, resolved or reopened and keeps the admin email for an exhausted run (banned admins are skipped, owners first); up to 5 messages go out at a time and organizations take turns. `notification_policies.page_severities` picks the severities (default `sev1,sev2`).
- People who lost access or are banned are skipped: a schedule passes their turn to the next person and lists them as unavailable for someone to replace, while a deleted target moves to the next step. A shift-start notice goes out by email and phone at the start and once up to a day before the next shift; a notice is not repeated within 1 hour (start) or 24 hours (day before), except to someone who was just handed the shift or has it back after someone else, at most 3 times an hour.
- A service or project with no escalation policy opens no run: the existing notification policy, reminders and one escalation step behave as before. Test pages go only to people, not channels, and are rate-limited per project.
- One SRE incident can have one public post per status page; `incidents.sre_incident_id` is the link (`sre_incidents.status_page_incident_id` is only a legacy pointer to the first). Status changes go through `updateStatusPageIncident` (`app/src/lib/status-page-incident-core.ts`): the timeline composer posts to every open linked post, the sidebar's **Post to status page** attaches another page, and the UI and REST resolve (`publishToStatusPages`, never MCP) publish the resolution to each open post with its own notify setting, after the resolve commits. AI drafts the customer status update (`app/src/actions/sre-status-update-draft.ts`, `app/src/lib/sre/status-update-draft.ts`) as text only; a person edits and posts it. **Ask Copilot** on the incident page links to `/copilot?incident=<id>`.
- An alert's service comes from `findServiceForSource` (`app/src/lib/sre/source-service.ts`): `monitors` links first, then `owned`, then `depends_on`, then the oldest link.
- After a reopen, runs that finished before it (`beforeReopen` in `app/src/lib/sre/incident-open-period.ts`) describe the closed outage: the page marks them as the previous conclusion, a new brief may store its headline over them, and a post-mortem never credits them with the current root cause.
- Auto-investigation (`app/src/sre/lib/auto-investigate.ts`) is opt-in per policy and off by default (`auto_investigate_enabled_at`, migration 0058): SEV1-2 full investigation, SEV3-4 triage. It takes an advisory lock, holds no DB transaction across the AI call, and retries after a failed run, up to `MAX_AUTO_ATTEMPTS` (3) per incident. Attempts count only automatic runs (`sre_investigation_runs.origin = 'auto'`, migration 0061; manual runs do not use up automatic attempts), and the instance-wide triage (`startAutomaticIncidentTriage`) stops at the same cap with a `retry_limit` timeline entry. `insertSreRun` (`app/src/sre/lib/run-insert.ts`) counts every running run of the organization and inserts under one organization advisory lock: an automatic run starts only while fewer than `MAX_AUTO_RUNNING_PER_ORG` (3) are running, a manual one while fewer than `MAX_MANUAL_RUNNING_PER_ORG` (10); a refused manual start returns 409 with a try-again message.
- Six display statuses (`app/src/lib/sre/incident-status-display.ts`: Triggered, Acknowledged, Investigating, Fixing, Monitoring, Resolved) map from the seven stored statuses. The API, MCP and CLI return `statusLabel`; status filters take stored values.
- Investigations are evidence-first: they read stored native evidence (monitors, runs, alerts) before any live connector, and live sources are opt-in per run. Token use from investigations, triage, briefs and Copilot counts against the daily org cap (see Environment configuration).
- Connector and private-agent credentials stay encrypted/server-side and are never placed in prompts, browser payloads, logs, or model-visible errors.

## Tool and provider behavior

- Tool schemas validate inputs and bound output size. Treat provider/tool output as untrusted evidence.
- Jira, Confluence, and Notion are read-only knowledge connectors (Notion is direct only; Jira and Confluence also run on a Private Agent in `worker/src/private-agent/private-agent-knowledge.ts`). Page text is redacted, size-capped, fenced as untrusted document evidence, and fetched for top results only. Slack, Teams, Webhook, Kafka, and RabbitMQ are not evidence sources; unsupported records show as Unsupported and must be disableable.
- Cancellation and timeout propagate through model streams, tools, polling, persistence, and UI state.
- MCP connectors are Private Agent only, Streamable HTTP only, never stdio. Only tools allowlisted by a user with `sre_connector:configure` can run (description and schema are pinned at allowlist time); arguments are validated against the saved schema in `app/src/sre/tools/mcp-tools.ts` and again in `worker/src/private-agent/mcp-client.ts`. Output is text/JSON only, redacted, and untrusted; server read-only hints never authorize a call. The agent must run the same release as the app.
- Private Agents report `capabilities.sreConnectorTypes` (worker `SUPPORTED_SRE_CONNECTOR_TYPES`), stored in `private_agents.metadata`; the job router refuses types an agent did not report (`private_agent_outdated`), and agents that report nothing are treated as supporting only the 10 original types. Keep the worker list equal to `PRIVATE_AGENT_CONNECTOR_TYPES` (a spec enforces it). Workers fail unknown-type jobs with `unsupported_connector_type` instead of re-leasing them.
- A Private Agent job shared through an idempotency key keeps a `private_agent_jobs.waiters` count (migration 0060): the inserting caller starts at 1, reusers join, and a caller whose bounded wait ends leaves; only the last one out cancels a queued job (`app/src/lib/sre/private-agent-job-cancel.ts`). A caller that crashes mid-wait never leaves, so the job ages out of the queue. Finished jobs are purged after 30 days (newest per connector kept) by `telemetry-retention.ts`.
- A leased Private Agent job is held for `budget.maxSeconds` × 3 plus 45 s (`leaseTtlMs`), so the agent stops sending a result after those 45 s (`RESULT_REPORT_MS`). A poll whose client is gone gets no job, and rotating a token requeues open jobs. Requeue only through `requeueInterruptedJobs`: an MCP `call_tool` that is not limited to read-only tools fails with `mcp_result_unknown` instead of running twice. An offline agent is retryable for the model (`PrivateAgentUnavailableError`), never a failed connector.
- A connector that can return only part of an answer must set `lastSearchTruncated` (agent: `truncated`), also with 0 rows. Time series become one record per series (`prometheusSeriesSummary`, `timeSeriesResult`), never one row per sample. Rows that are not one number per time and series stay rows, so no value is merged or lost.
- Retry only transient/idempotent operations; prevent duplicate messages, actions, tool records, usage events, and charges.
- Observability providers (Jaeger, New Relic, Splunk, Google Cloud, Azure Monitor) and the shared CloudWatch metric reader live in `app/src/lib/sre/connectors/providers/` and are copied to `worker/src/private-agent/providers/`; edit the app files and run `npm run sync:sre-providers` in `app/`. Queries are read-only (reject Splunk write commands, non-SELECT NRQL, KQL control commands) and always time-windowed. New Relic, Google Cloud, and Azure call fixed vendor hosts.
- Provider fallback (including deterministic evidence-brief fallbacks) must preserve tenant scope, safety policy, configured model selection, usage accounting, and error semantics.
- Investigation results are structured and validated in `app/src/sre/lib/investigation-output.ts` (conclusion, confidence, ranked hypotheses; Inconclusive is valid; a hypothesis is Validated only with evidence from this incident). Similar past incidents (5 resolved, 180 days, same project) and user feedback notes are hints, never evidence. Post-mortem drafts are rate limited (5 per user per incident per hour) and fall back to a deterministic template. Their timeline comes from `postmortemTimeline` in `app/src/lib/sre/postmortem.ts`, which names events with `describeTimelineEvent` (`app/src/lib/sre/incident-timeline-format.ts`, shared with the Activity feed) and writes dates as fixed UTC; unknown sections stay empty, never placeholders. Changes under `app/src/sre/**` run the `sre-eval` CI gate.
- Redact secrets and sensitive telemetry before model invocation and persisted transcripts. Stored evidence can predate a redaction rule, so every read path passes it through `redactStoredEvidence` (`app/src/lib/sre/connectors/output-sanitizer.ts`).

## Resilience

- External calls have explicit connection/operation timeouts and abort handling.
- Use exponential backoff with jitter for safe transient retries; no circuit-breaker abstraction exists yet, so introduce one deliberately if sustained dependency failure needs containment.
- Fallbacks degrade explicitly and never bypass authentication, authorization, capacity, billing, or audit controls.
- Redis connections intentionally survive failover; QueueEvents blocking connections remain isolated from normal command timeout behavior.
- Distributed schedulers/locks use ownership tokens and bounded leases so one instance cannot release another’s lock.

## Memory and performance

- Bound transcripts, evidence, logs, tool output, arrays, caches, queue payloads, and export/result sizes.
- Stream large responses/artifacts and paginate growing datasets.
- Clean up timers, listeners, subscriptions, AbortControllers, child processes, temporary files, and browser contexts on every terminal path.
- Optimize database access from measured query plans/cardinality; preserve exact React Query cache-key parity between prefetch and hooks.
- Do not trade tenant/security checks for caching or performance.

## Environment configuration

- Environment access is mixed: the app reads `process.env` directly, and the worker combines `@nestjs/config` (`ConfigModule.forRoot()` plus injected `ConfigService`) with direct `process.env` reads in several services. No central schema helper exists today.
- Keep app, worker, deployment manifests, examples, docs, and health/config diagnostics synchronized. Self-hosting assets live in `deploy/docker/` (compose variants, `install.sh`, `init-secrets.sh`, `setup-k3s.sh`, `setup-gvisor.sh`) and are tested by `compose.spec.py` and `install.spec.py`; the user guide is `docs/content/docs/app/deployment/`. The worker reaches the Kubernetes API through the host firewall, which `/api/health` cannot see: `setup-k3s.sh --check-worker` tests that path, and `install.sh` runs it before it says ready. `backup.sh --restore` takes `.env` from the backup except the settings that describe the server (`HOST_SETTINGS`): add a new address, port or host path variable there.
- AI SRE gates live in `app/src/sre/lib/feature-gates.ts`: `SRE_ENABLED` defaults on, `SRE_AUTOMATION_ENABLED` defaults off. The worker reads its own copy of `SRE_ENABLED` only (`worker/src/monitor/services/sre-alert-triage-queue.service.ts`); `SRE_AUTOMATION_ENABLED` is app-only. Keep the two `SRE_ENABLED` checks in sync.
- AI SRE HTTP routes authorize through `app/src/app/api/sre/_auth.ts`; dynamic `[id]` routes reject malformed UUIDs before database access.
- Daily AI token cap per organization: `SRE_DAILY_TOKEN_LIMIT_PER_ORG` (default 2000000, `0` disables, UTC day, needs Redis, app only) in `app/src/lib/sre/sre-daily-token-limit.ts`. Investigations, triage, briefs, and Copilot share it; keep it in `app/.env.example`, the self-hosted docs table, and the AI SRE setup page. Investigation runs stuck for 5 minutes are marked failed by `stale-run-recovery.ts`.
- Validate required production values and fail closed when security-critical settings are missing.
- Never expose secrets through health endpoints, startup logs, client-prefixed variables, build output, or configuration APIs.
- Use distinct credentials/key namespaces for auth, encryption, object storage, AI providers, billing, email, and infrastructure.
- BullMQ Redis requires `noeviction`; production execution requires gVisor/isolation settings.

## Release management

```mermaid
flowchart LR
  CODE[Reviewed commit] --> CI[Required CI]
  CI --> TAG[Signed annotated release tag]
  TAG --> IMAGE[Immutable release images]
  IMAGE --> MIGRATE[Compatible migration]
  MIGRATE --> DEPLOY[Bounded deployment]
  DEPLOY --> ACCEPT[Exact-SHA acceptance]
  ACCEPT --> CLEAN[Fixture cleanup]
```

- Use semantic project versions and immutable image tags/digests; never deploy `main`, another branch name, or `latest` to production.
- Release tags must be annotated and signed with a key listed in `.github/release-allowed-signers`; unsigned, lightweight, or unlisted-key tags fail the publish gate. Agents never create, move, or delete tags or dispatch publish workflows (`docs/releasing.md`).
- Review database compatibility before rollout and order app/worker/migration changes for version skew.
- Migration `0043_sre_incident_management.sql` (incident assignee, acknowledgement, commander, resolution summary, post-mortem columns) is forward-only and must be applied before the app that reads it is deployed.
- CI must not use `pull_request_target` with untrusted contributor code or expose secrets to fork builds.
- A successful build/deploy workflow is not release acceptance. Verify deployed SHA, health, migrations, browser flows, RBAC/flags, workers/control plane, provider/billing gates, and cleanup.
- Keep changelog, package versions, deployment defaults, docs, and release evidence synchronized.

## Verify

- Cover tenant/RBAC denial before model/provider/tool execution.
- Cover cancellation, provider failure, transcript identity, retries, audit, usage/billing exactly-once behavior, and connector/private-agent boundaries.
- Use disposable non-production fixtures. Never inject failures into production, use customer credentials/data, exhaust limits, or spend quota only to repeat a proven scenario.

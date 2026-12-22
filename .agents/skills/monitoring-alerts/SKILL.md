---
name: supercheck-monitoring-alerts
description: Work on Supercheck HTTP request, website/SSL, ping host, port check, or Playwright synthetic monitors, wrong monitor status or uptime (false down, missing regions), check cycles, regional scheduling and aggregation, alert thresholds, state and history, incidents, or email, Slack, webhook, Telegram, Discord, and Microsoft Teams notifications.
---

# Supercheck monitoring and alerts

```mermaid
flowchart LR
  SCHED[Distributed monitor scheduler] --> Q[Regional queues]
  Q --> CHECK[HTTP, website, ping, port, or synthetic execution]
  CHECK --> AGG[Regional aggregation]
  AGG --> STATE{Alert state machine}
  STATE --> HIST[Alert history]
  STATE --> NOTIFY[Notification providers]
```

## Start here

| File | Why |
|---|---|
| `worker/src/monitor/monitor.service.ts` | Check execution per monitor type; SSRF-safe probes via `requestPinnedMonitorTarget` (`common/utils/pinned-monitor-request.ts`); cycle arrival recording |
| `worker/src/monitor/monitor-evaluator.ts` | Threshold, transition, and alert logic (`evaluateAndSendAlert`) |
| `app/src/lib/monitor-cycles.ts`, `worker/src/monitor-control/` (`cycle-policy.ts`, `monitor-cycle.service.ts`, `monitor-cycle.processor.ts`) | Durable check cycles: regional quorum, closing, aborting |
| `app/src/lib/monitor-aggregation-service.ts` | Regional rollup and uptime |
| `worker/src/notification/notification.service.ts`, `app/src/db/schema/notification.ts` | Providers, delivery, alert history |

## Monitor definition and execution

- Monitor definitions are tenant-owned configuration; executions and regional results are immutable observations.
- Preserve target, type, request/check config (method, headers/body, auth, timeouts, expected status/keywords, SSL checks), synthetic test reference, frequency, location selection, alert thresholds/flags, enabled state, and notification relationships across schema, APIs, UI, scheduler, queue, and worker. Monitor `retryStrategy` is deprecated and ignored.
- `ALLOW_INTERNAL_TARGETS=true` alone lets monitors reach intranet hosts (webhook channels additionally need `SELF_HOSTED`, via `allowInternalWebhookTargets()`); metadata and link-local addresses are always blocked for monitors, in the worker (`resolvePublicAddresses`) and the app (`monitor-target-policy.ts`).
- Check classification (`monitor.service.ts`, `common/utils/network-error.ts`):
  - **Down or error:** timeouts (`isTimeoutError`: code `ETIMEDOUT`, also inside `AggregateError`, or the message), DNS failures and `MonitorRedirectError` (limit, invalid or non-http redirect) count as down. An HTTP request timeout is stored as `status: 'timeout'` with `isUp: false`. Validation and system faults, UDP connect failures and an oversized 3xx body are `error`.
  - **Ping:** any `ECONNREFUSED` counts as up (the host answered); only the answering attempt is timed.
  - **TCP:** inner `AggregateError` codes decide over the copied outer code. Addresses that disagree (timeouts plus refusal or unreachable) are judged like a timeout. `expectClosed` passes on refusal, and on timeout only when the ping probe finds the host alive (it starts with the connect, tries both ports in parallel on the same vetted lookup and shares the timeout).
  - **UDP** (connected socket): ICMP refusal = closed, reply = open, silence = open|filtered (up; fails `expectClosed`).
  - **HTTP:** pins every vetted address with `autoSelectFamily`; `responseSize` is bytes. A body over the size cap is `up`/`down` by status, or `error` with no status or a keyword check. `isExpectedStatus` is strict and case-insensitive (`/^[1-5]xx$/`, `NNN`, `NNN-NNN` ascending, 100-599); malformed entries never match and the API rejects them.
- Monitor destinations are untrusted. Validate URL shape at configuration time; enforce SSRF-safe DNS-pinned resolution at execution time, re-applied on every redirect and against DNS changes.
- Scheduling is safe across app replicas: one BullMQ job scheduler per monitor under `scheduled-monitor-<id>` (`app/src/lib/monitor-scheduler.ts`), with a stable per-monitor offset so same-frequency monitors do not fire together. Startup and a repair sweep every 5 minutes remove orphaned schedules (deleted, disabled, paused, heartbeat, or a different `scheduledJobId`) and restore missing, stale-cadence or past-due ones, so a failed reconcile heals without a restart. Restarts and overlapping ticks must not duplicate dispatch. Locks, limits and legacy migration: see the execution-engine skill.
- `PATCH /api/monitors/{id}` merges `config` and `alertConfig` with `mergePatch` (RFC 7396: arrays replace, `null` deletes) in `app/src/lib/monitor-write.ts`; `PUT` replaces `config`. `PATCH .../status` takes only `up`, `down`, `paused`, `pending`, keeps `enabled` in step with `paused` and reconciles the schedule under a per-monitor lock. Turning a paused monitor back on goes through `withResumeWithinPlan` (plan-limit lock, 402/403/503), and the worker never un-pauses a monitor from an in-flight check. SSL expiry alerts are suppressed in maintenance like other alerts.
- Website SSL:
  - **Target:** SSL Check needs `https://`. `validateMonitorConfiguration` refuses a write that creates the `http://` combination but lets a monitor already saved that way keep saving, so every update handler passes `storedConfig` and `storedTarget`.
  - **When:** `shouldPerformSslCheck` uses `sslCheckFrequencyHours` (default 24; 6 h within 2x the warning window; 1 h inside it). A missing certificate, a `host` that differs from the target, or `valid: false` makes the check due on every run.
  - **Storage:** `recordSslCheck` saves the certificate and `sslLastCheckedAt` on `monitors.config.sslCertificate` with a jsonb merge. Both are worker-owned (`WORKER_OWNED_CONFIG_KEYS`): clients can neither set them on create nor wipe them on PUT.
  - **Verdict:** only a certificate verdict (expired, not yet valid, untrusted, hostname mismatch) fails the website check. A probe that read no certificate sets `sslWarning`, is not stamped, and retries next run.
  - **Alerts:** `checkSslExpirationAlert` alerts from `sslCertificate`, never from `sslWarning` text. An unreadable certificate keeps worker-owned `sslProbeFailure` `{since, host}` (new host restarts the clock; cleared by `recordSslCheck` or when SSL Check is off) and alerts once it is 24 h old, only while the site is up.
  - The detail page badge reads the stored certificate, falling back to recent results.
- Monitor write paths (create, `PUT`/`PATCH /api/monitors/{id}`, collection `PUT`) share helpers in `app/src/lib/monitor-write.ts`:
  - **Limits:** `frequencyMinutesError` (whole minutes 1-1440) and `timeoutFrequencyError(previous, next)`: `config.timeoutSeconds` may not exceed `frequencyMinutes * 60` or `MAX_CHECK_TIMEOUT_SECONDS` (300). It rejects only a save that widens an existing excess or raises a stored value, so a legacy row keeps saving; the worker caps HTTP, website, ping, port and SSL checks at 300 s at run time. AI endpoint and MCP checks keep their own 120 s and 60 s limits.
  - **Fields:** `sanitizeMonitorFields` (name, target, `customMessage`) never rewrites credentials in `config.auth`; `thrownStatusResponse` maps errors.
  - **Alert config:** every `alertConfig` write (including `null` and a disabled config) validates provider ids against the project and replaces `monitor_notification_settings` rows in the monitor's transaction (`syncMonitorProviderRows`). `POST`/`DELETE .../notifications` mirror the rows back (`mirrorProviderRowsToAlertConfig`). The collection `PUT` touches `alertConfig` only when the body has it.
  - **Schedule:** after a write that changes the check, routes call `reconcileMonitorSchedule` (`app/src/lib/monitor-schedule-reconcile.ts`, per-monitor lock) and answer 503 with a retry message when Redis fails; the row stays saved. The worker runs the target and config saved on the row, and skips a queued check whose type has changed.
- Location selection maps deterministically to worker queues and rejects unknown/unavailable locations deliberately.

## Aggregation

- A regional result and aggregate monitor state are separate. Never infer global health from one region.
- Define how missing, late, timed-out, and conflicting regional results affect aggregate status; preserve that rule across dashboards, APIs, and alert evaluation. Cycle status is `open`, `closed`, or `aborted` (`app/src/db/schema/monitor-cycles.ts`), and the work is split:
  - `decideMonitorCycle` in `worker/src/monitor-control/cycle-policy.ts` computes the regional quorum decision only.
  - `MonitorCycleService.closeCycle` (`monitor-cycle.service.ts`) applies it: monitor status, synthetic missing-region results, and alert evaluation.
  - `monitor-cycle.service.ts` aborts cycles for paused or disabled monitors. An aborted cycle writes no synthetic failures, so it does not count against uptime.
  - `monitor-cycle.processor.ts` backs off and retries closure when a dependency check is temporarily unavailable, instead of failing the cycle.
  - `recordCycleArrival` in `worker/src/monitor/monitor.service.ts` treats a cycle owned by another monitor as absent, and a result for a closed or aborted cycle never re-evaluates it.
- Multi-region status is judged over the regions enqueued for that check (`expectedLocations` in the job data, `LocationService.calculateAggregatedStatus`'s third argument, and the persisted cycle's `expected_locations`), not every configured region. The app skips regions with no live worker heartbeat; those never count as down. The legacy aggregation path names them in the alert reason ("not run: …"); the cycle-closure path (`MISSING_CYCLE_CLOSURE_ENABLED`) judges only the expected set and does not list them. An enqueued region with no result is never counted as up: the legacy grouped path waits for every expected result before judging status (a job that fails for good writes an error result), while the cycle-closure path closes at its quorum or deadline and counts missing regions as down. The app persists the cycle with `publish_pending = true` and clears it after `addBulk`; a cycle still pending at its deadline with no results and no arrival is aborted, never closed as missing-region downtime (older apps leave it false and keep the old behaviour). The mark is retried 3 times and an error naming the cycle is logged if it still fails; any result or arrival row makes a stale flag irrelevant. Residual case: mark failed on all attempts and every region silent, so a genuine all-down cycle is aborted without an alert (the error log is the only signal). Alert `locationResults` come from the frozen closure (synthetic row for a missing region, rows up to the observed time), not a fresh newest-row query. Jobs without `expectedLocations` (rolling deploy) fall back to the configured regions. The Redis `monitor:aggr:completed:<group>` marker lives 2 hours (`AGGREGATION_COMPLETED_TTL_SECONDS`); the persisted `aggregationEvaluation` in the DB is the durable duplicate guard.
- Heartbeat deadlines: an interval monitor is due `last + frequencyMinutes`; a cron one (`config.heartbeat.cron`, `timezone`) is due at the `nextDueAt` the ping route stores with each ping (`app/src/lib/heartbeat/schedule.ts`, keyed by `dueFor`, gap in `dueGapMs`). The worker has no cron library, so it only reads those state keys and ignores a stale one (other schedule, or older than the anchor). `/<exit code>` (0-255) is parsed strictly in the `[action]` route; 0 is a success ping, others a fail.
- Use consistent units and boundaries for latency, uptime, thresholds, and time windows.
- Uptime counts CHECKS, not regional rows (`isCycleUp` in `monitor-aggregation-service.ts`, same math as the worker's `decideMonitorCycle`):
  - **Cycle:** rows sharing an `execution_group_id` are one check, judged by the persisted `monitor_cycles` snapshot, else the monitor's current `locationConfig`; a missing region is down. Rows without a group count once each. A cycle belongs to the period of its earliest row.
  - **In flight:** a cycle still missing a region is left out until its `deadline_at`, or 60 minutes after its first row when there is no cycle row.
  - **Scope:** the combined (`location` null) aggregate row and `/stats` use this; per-location rows and `/location-stats` stay per region. Unknown `location` filters answer 400 on `/stats` and `/results`.
  - **Aggregation:** visits every monitor with raw rows in the lookback, including paused ones. It recomputes 24 h (hourly) and 7 days (daily); `runDailyAggregation(days)` rebuilds further back within raw retention, and rows older than this rule keep regional counts until then. A stale aggregate is deleted only when raw rows exist from before its period. `/stats` reads raw rows for a period without an aggregate row.
  - **Response times:** up checks only (> 0 ms). 24h p95 is raw `percentile_cont`; 30d p95 merges the daily `response_histogram` (within ~2.5%).
- Store enough immutable evidence to explain why an alert transitioned without retaining secrets or unrestricted response bodies.

## Alert state and history

- Model transitions explicitly using the current states and consecutive-failure/recovery policy.
- Persist state transitions with the result that caused them; `alert_history` records each delivery attempt (provider, status, outcome).
- Deduplicate repeated failing observations while preserving meaningful reminders/escalations configured by the product.
- Recovery closes the active condition once (one recovery alert per outage). There is no mute feature.
- Monitor failure alerts are capped at 3 per sequence:
  - **Timing:** the first is sent at the threshold, then reminders once `N * (2^k - 1)` more failures have passed (k = alerts already sent, N = `max(5, 2 x threshold)`), so the gap doubles.
  - **Windows:** each alert has a window of N checks from that point, but never earlier than `lastAlertCount - threshold + N * 2^(k-1)`, so a late alert keeps the full gap. An undelivered alert stays due and retries on each check until its window closes; it may then use later windows. `alertsSentForFailure` stores the windows used.
  - **State:** the counter and `config.aggregatedAlertState.lastAlertCount` are saved after a delivered send, single-location too. `persistAggregatedAlertState` writes only `config.aggregatedAlertState`, via `jsonb_set`.
- `alert_history` error and message text has URL credentials and query values redacted.
- Stale scheduled checks (`MonitorDynamicWorkerService.isStale`; the scheduler sets `scheduledCheck: true`):
  - **Bound:** a first-start job older than `max(3 x scheduling interval, 3 min)` by `job.timestamp` (synthetic interval at least 5 min).
  - **Skipped when stale:** its cycle is already closed, a real `monitor_results` row newer than the job exists for the same monitor and region (any region for a legacy all-region job), or another late job claimed the run (`claimLateRun`, one per monitor and region in Redis). Otherwise, or if a lookup or the claim fails, it runs late, so a backlog does not freeze status.
  - **Cycle already closed:** skipped at any age. This cannot undo a down result or alert already recorded at the deadline.
  - **Never skipped:** manual runs (no flag), retries and deferrals (`attemptsStarted > 1`).
  - **Effect:** no result, downtime or alert. `MonitorService.dropStaleRegion` removes the region from the expected set (cycle `expected_locations`, or Redis `monitor:aggr:dropped:<group>` on the legacy path), so the others are still judged. The `_regionDropped` flag resumes a delayed drop.
  - **Signals:** an info log per skip and one aggregated warning per minute (the worker has no metrics endpoint). A check within the age limit whose cycle already closed logs at debug only and is not in the warning. A burst means queue saturation or clock skew: `checkedAt` is worker time and `job.timestamp` app time.
- Job failure/timeout alerts belong to a run (`alert_history.run_id`, partial unique index `(job_id, run_id, provider)`):
  - **Claim:** under a per-job advisory lock the worker inserts a `pending` row, then marks it `sent` or `failed`. A failed provider is retried for the same run; reminders stay capped at 3.
  - **Owed alert:** the alert a finished run owes is saved in the same write as its final status (`runs.metadata.pendingJobAlert`, `worker/src/execution/services/pending-job-alert.ts`) and removed by `handleJobNotifications`. Cancelled and interrupted runs, and runs without a job, owe none. Every new terminal write that alerts must save it too.
  - **Takeover:** if the worker dies in between, the stalled-run sweep of any worker takes over after a 5-minute lease (at most 5 takeovers, runs finished within the last day).
  - **Redelivery** (`redeliveredFor`): judges thresholds and recovery on the history at the run's finish time, reclaims its own `pending` rows, skips channels already sent, and opens no page if the job has passed since. A channel recorded as `failed` is not owed again.
  - Streak membership goes by `observed_at`, not `sent_at`. A crash after sending but before recording can repeat an alert.
- Monitor alerts are claimed per provider before sending (`MonitorAlertService.claimProviders`):
  - **Key:** `(monitor_id, outage_key, type, alert_ordinal, provider)` under a partial unique index; unkeyed rows stay outside it. `outage_key` is one failure sequence plus the recovery that ends it. `alert_ordinal` is the reminder window (0-2) for failures and 0 for the recovery.
  - **Minting:** where the counters are committed. Multi-location in `aggregatedAlertState.outageKey` (`getNextAggregatedAlertState`, reused only while `consecutiveFailureCount > 0`); single-location in the result row's `details.outageKey` (`nextOutageKey`).
  - **Claim:** one upsert of `pending` rows, ids sorted. It takes over a `failed` row with `claim_attempts` below 5, or a `pending` one older than 2 minutes (`sent_at` is the claim clock). Only claimed providers are sent to. A claim that cannot be made, or a missing outage key, sends unclaimed.
  - **Outcome:** `delivered` means no provider is still owed the alert, so one failed channel is retried alone. `alreadySent` only catches the counters up after a lost write. `gaveUp` (every provider used its attempts) ends the window like a delivery but is not reported as sent. A 401 or 403 is terminal: it uses up the attempts at once.
  - **Recording:** each row is finished when its own send settles (`onSettled`, up to 5 write attempts, then again before this process's next claim). For a failure alert whose outcome cannot be written, the incident opens from the known delivery (`enqueueSourceFailure`), since triage skips `pending` rows.
  - **Recovery:** one held by another evaluator's live claim is retried (`deliveryFailed`), so a dead holder cannot lose it.
  - **Known limits:** a database error while recording can repeat an alert after 2 minutes; a provider that keeps failing past its window gets the next window's alert while the others get a repeat; two simultaneous first checks of a single-location monitor can mint two keys.
  - **Retention:** `AlertHistoryCleanupStrategy` keeps keyed rows of monitors currently `down` or `error`.
- `alert_history` is owned by a project (`project_id`, cascades) and outlives its monitor or job: `monitor_id`/`job_id` are `ON DELETE SET NULL` (migration 0102), so a row with both NULL is shown as a deleted target under its stored `target` name. Every insert sets `project_id` (the worker derives it from the monitor or job; a trigger fills it for older workers). Readers scope by `project_id`; never join through monitors/jobs for tenancy, and the triage paths skip rows whose ids are NULL. Project purge clears the history in batches.
- SSL renewed notice: delivering an `ssl_expiring` warning stores `config.sslAlertState` `{id, host, validTo?, warnedAt}` (worker-owned; kept for the same host). A later certificate read that is valid with `daysRemaining` above the warning window, or a later `validTo`, sends one `ssl_renewed` notice claimed under `sslAlertState.id`, then clears the state; none without a stored warning, held back in maintenance, retried on the next read if undelivered, and given up (state cleared) once every channel used its 5 attempts. A warning that was an unreadable certificate has no `validTo`, so its notice reads "readable again". The state is also dropped when SSL alerts, alerts or SSL Check are turned off: at write time by `dropStaleSslAlertState` in `updateMonitorHandler` (deletion is the only client-side change to this worker-owned key), and by the worker when it next evaluates; with SSL Check off `checkSslExpirationAlert` returns before any SSL alert, so an in-flight read cannot warn after checking was disabled. A new outage never reuses the key of a recovered one: `getNextAggregatedAlertState` reuses a key only while `consecutiveFailureCount > 0`. `ssl_renewed` never goes to incident triage (worker skips it, `background-alert-triage` and `isActionableAlertForIncident` ignore it) and webhooks get `resolve` with the `ssl:` dedup key.
- Alerts open incidents: a sent or failed (not pending) `alert_history` row is queued for `app/src/sre/lib/background-alert-triage.ts`, which opens or joins one incident per monitor or job. The monitor-control process (cycle closure) has no queue access by design: its `SreAlertTriageQueueService` is a no-op stand-in (`controlPlaneSreTriageQueue`), and the app's incident sweep (`openUnsignalledFailures`) opens the incident of any down monitor whose current outage used an alert window (result row or `aggregatedAlertState` `alertsSentForFailure >= 1`) but has no incident alerted since `last_status_change_at`; recovery is resolved by the sweep's recovery reconcile. `alertConfig` carries `incidentEnabled` (default on), `incidentSeverity` (`auto` or `sev1`-`sev4`) and `autoResolveIncident` (default on); a recovery resolves the open auto-opened incident when it is on, even if recovery alerts are off. Only `SRE_ENABLED` is needed; `SRE_AUTOMATION_ENABLED` gates AI triage. A monitor with alerts off but `incidentEnabled: true` is incident-only (`isIncidentOnly`, `tracksAlertState` in the evaluator; `incidentsEnabled` in `app/src/lib/incident-settings.ts`), and `channelsOptional` there lets an enabled alert have no notification channel when it still opens incidents. `sre_incidents.alert_count` and `last_alert_at` (migration 0063) count the opening alert plus repeats. Keep these fields in sync across the app schema, worker, CLI schema, MCP tools and OpenAPI.
- Alert acknowledgement is not implemented; incident acknowledgement is (see the SRE operations skill). Manual status changes require permission, tenant scope, audit events, and race-safe updates.

## Notification providers

- Provider definitions (email, Slack, webhook, Telegram, Discord, Teams; webhook presets for PagerDuty, Jira Service Management, Splunk On-Call, Better Stack, and incident.io) are scoped to their owning tenant and secrets remain encrypted/redacted.
- Render messages from bounded, escaped data. Do not leak headers, variables, tokens, raw response bodies, or internal errors.
- Delivery uses bounded timeouts. Slack, Telegram, Discord, Teams and webhooks retry 429, 5xx and network errors (`fetchWithRetry`); email is single-attempt.
- Notification text is sanitized centrally: monitor targets and URLs inside messages have userinfo and sensitive query values redacted, Slack text escapes `&`, `<`, `>`, webhook delivery errors go through `safeSendError`, an email with no deliverable recipient is a failure, and a synthetic monitor whose variables or secrets cannot be resolved reports `error` without running the test. `sanitizeResponseBody` truncates before redacting and uses bounded regexes.
- Webhook destinations use SSRF protection (allowlisted hosts, DNS pinning). Notification delivery is strictly outbound; no inbound callback route exists.
- Record delivery outcome and safe provider diagnostics without blocking the monitor’s terminal persistence indefinitely.

## Verify

- Unit-test threshold boundaries, state transitions, deduplication, recovery, and partial/missing region behavior.
- Integration-test scheduler ownership, queue routing, worker output, and provider retry/idempotency.
- Test cross-tenant provider/monitor access and secret redaction.
- Use disposable provider endpoints and clean them up; live delivery acceptance remains separate from automated tests.

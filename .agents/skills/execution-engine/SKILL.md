---
name: supercheck-execution-engine
description: Work on Supercheck BullMQ queues, schedulers, capacity management and worker admission, Playwright or k6 execution, runs stuck queued or stalled, monitors, dynamic locations, cancellation, Redis, Kubernetes Jobs, gVisor, or app-worker execution contracts.
---

# Supercheck execution engine

```mermaid
flowchart LR
  TRIGGER[Manual, schedule, webhook, CLI] --> GATE[Atomic capacity reservation]
  GATE --> Q[(Regional or global BullMQ queue)]
  Q --> W[NestJS worker]
  W --> JOB[Kubernetes Job]
  JOB --> GV[gVisor sandbox]
  GV --> RESULT[Database and object storage]
  RESULT --> RELEASE[Terminal state and capacity release]
```

## Start here

| File | Why |
|---|---|
| `app/src/lib/capacity-manager.ts` | Atomic Redis reserve/release (app-side admission) |
| `worker/src/execution/services/execution-admission.service.ts`, `execution-queue-fairness.service.ts` | Worker-side admission and fairness, the enforcement point |
| `app/src/lib/queue.ts`, `app/src/lib/job-scheduler.ts`, `app/src/lib/monitor-scheduler.ts` | Queues, connections, schedulers |
| `app/src/lib/status-page-scheduler.ts`, `app/src/lib/sre/incident-renotify.ts`, `app/src/sre/lib/background-alert-triage-processor.ts` | App-owned BullMQ workers (`status-page-jobs`, `sre-incident-renotify`, `sre-alert-triage`); `closeQueue()` in `queue.ts` closes each on SIGTERM, so new ones need a shutdown hook there and an entry in the Bull dashboard and worker queue alerting |
| `app/src/lib/location-registry.ts`, `app/src/lib/monitor-location-routing.ts` | Location normalization and queue routing |
| `worker/src/common/security/container-executor.service.ts` (+ `.spec.ts`) | Kubernetes Job rendering: runtime class, deadlines, TTL |

## Workload model

- App routes/actions/schedulers admit and enqueue Playwright, k6, and monitor work.
- Scheduler processors execute in the app tier so scheduled work passes through central capacity policy. Workers must not consume scheduler payloads.
- Worker processors under `worker/src/execution`, `worker/src/k6`, and `worker/src/monitor` run independently from the app release.
- Regional queues target configured locations; global queues are used only when any eligible worker may process the job.
- Queue constants, payload types, status enums, retries, timeout meanings, IDs, and result contracts must remain in app/worker parity.

## Capacity and idempotency

- Organization-level admission is the capacity source of truth. Running and queued reservations use atomic Redis operations and fail closed if capacity state cannot be trusted. App-side checks are advisory; worker admission enforces.
- On Cloud, synthetic monitor checks skip the app-side queue but still reserve in worker admission, so checks and runs of one organization share its plan's `runningCapacity`. They do not take the worker pod's single run slot, so they cannot block another organization's run there (`synthetic-capacity-isolation.pg.spec.ts`). A check that finds its organization full leaves its cycle (skipped, not down); a run waits and retries. Self-hosted has no organization limit.
- Reserve before dispatch. Release exactly once on every terminal path: completion, terminal failure, cancellation, timeout, dispatch failure, and unrecoverable worker loss.
- Retryable BullMQ attempts retain the reservation until the job becomes terminal.
- Duplicate delivery, scheduler overlap, API retries, and webhook retries must not create duplicate executions or double-release capacity.
- Keep configured app capacity, worker replicas, per-processor concurrency, and Kubernetes resource ceilings coherent.

## Redis and BullMQ

- Redis must use `maxmemory-policy noeviction`; evicting queue keys can lose or corrupt jobs.
- General queue operations may share appropriate base connections.
- Reach the raw Redis client of a Queue, Worker or QueueEvents only through `commandClient()`/`blockingClient()` (`app/src/lib/bullmq-clients.ts`, `worker/src/common/bullmq-clients.ts`): BullMQ 5 and 6 keep them in different places, and the consumer watchdogs report a healthy worker as dead if they read the wrong one.
- Every `QueueEvents` consumer needs its own dedicated connection because blocking `XREAD` cannot share a normal command connection. In the app, pass Redis options (`buildRedisOptions(...)`) so BullMQ creates and owns it; an external `duplicate()` gets duplicated again and leaks.
- Do not set `commandTimeout` on shared options inherited by QueueEvents (see the note in `app/src/lib/queue.ts`); non-blocking clients such as the stalled-job handler may set it. Keep bounded connection establishment while allowing intentional failover reconnection.
- Startup scheduling runs under a Redis init lock and must be atomic and idempotent across replicas. Data-lifecycle cleanups use `upsertJobScheduler` (id `<entity>-cleanup`, same template name as the legacy repeatable, so an old replica's remove-then-add leaves one schedule); startup removes the legacy `<entity>-cleanup-recurring` repeatable once. The data-lifecycle `QueueEvents` (one per queue) is created lazily on the first manual cleanup and closed at shutdown. Short urgent strategies (`URGENT_CLEANUP_ENTITY_TYPES`: trial lifecycle, deletion sweep, credential revocation retry) run on `data-lifecycle-urgent`; heavy ones stay on `data-lifecycle-cleanup` at concurrency 1. Startup removes an urgent strategy's scheduler from the heavy queue, and both workers dispatch by entity type, so a job an older replica still schedules there runs once. Each run holds a token-owned lock (`app/src/lib/cleanup-lock.ts`: `SET NX PX`, renewed by a compare script up to a maximum hold of 50 minutes, compare-and-delete release); a holder that loses it sees its abort signal and stops at the next batch.
- Scheduled jobs (Playwright and k6) live in the single `job-scheduler` queue; the processor branches on the DB `jobType`. Job and monitor schedules are BullMQ job schedulers under deterministic ids (`scheduled-job-<id>` with cron + UTC, `scheduled-monitor-<id>` with `every` + a per-monitor offset in (0, every)), the id also being the template job name, so `scheduleJob`/`scheduleMonitor` upsert one id and `deleteScheduledJob`/`removeScheduledMonitor` remove one id (with its next delayed tick); neither scans the queue. `monitors.scheduled_job_id`/`jobs.scheduled_job_id` keep the entity id. Only init and repair scan (`getJobSchedulers`, `app/src/lib/scheduler/scheduler-entries.ts`).
- Legacy md5-keyed repeatables of the previous release migrate at init under the init lock: the scheduler is upserted first, then every legacy key of that entity is removed (idempotent, so several replicas converge). During a rolling deploy an old replica can re-add a legacy repeatable; a legacy tick that finds the scheduler removes itself and does not run, and repair removes the rest by key (`removeJobScheduler` accepts a legacy md5 key too; do not use the `*Repeatable*` calls, BullMQ 6 drops them). Residual window: until the last old-release pod stops, an old pod can run a legacy tick in the same slot the new scheduler fires. An updated pod can too, if its scheduler lookup fails on that tick. Both sides skip when the job already has a queued or running run, so a double run needs both inserts inside the same instant; it ends with the rollout (plus at most one 5-minute repair sweep). Deleted, deleting, heartbeat and legacy ticks remove their own schedule; a paused monitor's scheduler is left (resume upserts the same id).
- Init and the periodic repair (`repairJobSchedules`/`repairMonitorSchedules`, every 5 min, own locks, the job repair skipped while the init lock is held, 100 entities per sweep from a rotating cursor, re-reading each row so a concurrent edit, pause or delete wins) share one sync: remove orphaned and migrated schedules, then (re)schedule live entities whose scheduler is missing, on a stale cadence, unrecorded or past due (`next` older than now - 5 min); a scheduler already current is skipped, so a restart does not rewrite every schedule. They also remove delayed `repeat:<key>:<ms>` ticks whose key is no longer in the `repeat` set. Scheduler workers use a 30 s `lockDuration` (BullMQ renews at half).
- With no `commandTimeout`, commands wait in ioredis's offline queue during an outage. Enqueue entry points (the `add*ToQueue` producers, the execution rate limiter, the API-key trigger route and the scheduler tick) call `assertExecutionQueueReady()` / check `status === 'ready'` before any run row or reservation, (a client that is connecting or reconnecting, i.e. a cold start or a 1-3 s Sentinel failover, gets one shared bounded 2 s wait, `app/src/lib/redis-ready.ts`; only an ended client fails at once, and `close` is not treated as terminal because ioredis emits it before every retry) so the request gets the existing 503 (`EXECUTION_QUEUE_UNAVAILABLE` / `EXECUTION_ADMISSION_UNAVAILABLE`) instead of hanging.
- Promotion deletes nothing it still needs: the payload `capacity:job:<id>` gets a short expiry in the promotion script and is deleted after `queue.add`, so a crash in between lets the worker's orphan sweep recover the run (once it is past its 30-minute age bar; the payload's 15-minute grace also covers a `queue.add` stalled by a failover) instead of after 48h. The drift reconciler corrects the running counter by compare-and-set against the value it read, so a concurrent INCR/DECR is never overwritten.
- A scheduler tick is idempotent: its run carries `metadata.scheduleTickKey` (`<repeat job id>:<attemptsMade>`) and a redelivered tick that already created a run is skipped, and the check-and-insert runs under a transaction-scoped advisory lock on the tick key (BullMQ only redelivers after the lock expired, but a processor that lost its lock keeps running, so two can overlap); a BullMQ retry (higher `attemptsMade`) is a new tick on purpose. A tick that finds Redis not ready fails before creating a run and is retried by BullMQ (3 attempts, ~15s of backoff); a longer outage loses that cron run. Usage is metered per attempt (`runId:attempt:N`).
- Monitor connection count across app replicas, workers, schedulers, dashboards, and event streams.

## Payloads, secrets, and artifacts

- Queue payloads contain trusted identifiers and bounded safe execution inputs—not decrypted tenant secrets.
- Workers resolve current scoped variables immediately before execution and redact values from output.
- Large scripts/results/artifacts belong in bounded payload/storage paths, not oversized Redis values or unbounded process memory.
- Artifact upload failures have explicit timeout/retry behavior and cannot leave runs permanently active.

## Cancellation and failures

- Cancellation is idempotent: mark intent, stop queued work or signal active work, terminate the execution Job when necessary, persist one terminal state, and release capacity once.
- Runs cancelled before any worker picks them up must still be finalized, and give-up paths (for example capacity-wait timeouts) must not overwrite an existing cancellation marker. Cancellation is asynchronous to API callers and E2E tests.
- Capacity and unverifiable-execution give-up paths use `DbService.failRunUnlessCancelled`; its single guarded write prevents a late cancellation from being overwritten and preserves terminal results.
- Let BullMQ retry eligible failures; do not swallow processor errors after marking an intermediate state. Once an execution container has run, a post-run failure (report upload, result save) is `UnrecoverableError`: a retry would run the test against the customer's target again.
- A busy pod throws `ExecutionCapacityError` before any reservation so the processor delays the job (`deferForCapacity`) without spending an attempt.
- A full namespace ResourceQuota is capacity, not a run failure: a quota 403 on Job create, or a pod the quota kept from being created for the 120s pod wait, returns `capacityExhausted` (pods are listed before and after the Job is deleted and again 2 s later, then the Job's `SuccessfulCreate` events are read, which outlive a garbage-collected pod; any pod or event means the start cannot be ruled out and the run is not re-run. Events are best-effort; a hard barrier would need Job patch or Secret delete RBAC) and the services throw `ExecutionCapacityError`, so the run waits in the queue for at most 30 minutes in total (`QUOTA_WAIT_BUDGET_MS`, separate from the organization deferral limit). A cancel during the pod wait ends it at once as cancelled. Users see `EXECUTION_QUOTA_ERROR` (or `EXECUTION_QUOTA_UNCONFIRMED_ERROR` when the start cannot be ruled out), never the cluster's text; on Cloud the unconfirmed one sits on the `APP_FAILURE_MESSAGES` allow-list in `app/src/lib/run-failure-reason.ts`, as do the 30-minute capacity-wait, stalled-run and k6 job-deleted messages. Admission is per organization and does not count the namespace quota, so keep the quota at or above the Jobs all worker processors can run at once.
- Stalled-job policy is bounded: Playwright and k6 workers use a 5-minute `lockDuration`, while monitor workers use 15 minutes to allow for slow synthetic checks. Locks are renewed while workers are alive, so a crashed worker frees its run quickly, and the age-based stalled-run sweep stays above the 60-minute maximum run.
- Worker shutdown stops queue intake and reports not-ready, then drains for `WORKER_SHUTDOWN_DRAIN_MS` (max 65 minutes) while in-flight work finishes. The drain counts everything picked up (`trackInFlight`), not only runs that already have a Job, and nothing creates a Job after it ends. Remaining Jobs are then deleted.
- A restart-interrupted run is `interrupted`, never a user cancellation. If its pod never started it is delayed with `ExecutionCapacityError` (no attempt, no billing) and another worker runs it. If it had started it is terminal: not re-run, stored with "Interrupted by worker restart" and each engine's existing error status (Playwright `failed`, k6 `error`), and it sends no job notification or alert (treated like `cancelled` by `handleJobNotifications`).
- Teardown that in-flight runs depend on (the shared Redis client, SMTP transport, queue workers) runs in `onApplicationShutdown`, after the drain. `ContainerExecutorService.onModuleDestroy` owns the drain: it stops intake, drains in-flight work, clears cancellation timers and deletes the remaining Jobs. Other `onModuleDestroy` hooks only stop intake and timers. Queue workers close only after the drain.

## Production sandbox

- Production execution runs in a dedicated namespace with `runtimeClassName: gvisor` and fails closed if required isolation is unavailable.
- `EXECUTION_RUNTIME_CLASS_NAME=none` is local-development only.
- Jobs use the zero-permission execution service account, non-root identity, read-only root filesystem, dropped capabilities, no privilege escalation, bounded writable storage, CPU/memory/ephemeral limits, and deadline/cleanup settings. The pod template carries `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"`, and `activeDeadlineSeconds` is the timeout plus 120 s (the worker's own wait caps near that and deletes the Job).
- Namespace LimitRange/ResourceQuota and worker-configured ceilings stay aligned.
- NetworkPolicy denies by default and allows only required DNS/egress. Application SSRF protection remains required even with network isolation.

## Verification

- Test races at capacity boundaries, duplicate dispatch, retries, cancellation timing, Redis loss/recovery, worker loss, timeout, upload failure, and cleanup.
- Test rolling app/worker compatibility and location normalization/routing.
- Render the actual Kubernetes Job and security policy; source-template review alone is insufficient.

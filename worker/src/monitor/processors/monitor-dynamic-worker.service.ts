import { registerConsumer } from '../../common/consumer-watchdog.service';
import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  OnApplicationShutdown,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker, Job, DelayedError, UnrecoverableError } from 'bullmq';
import { consumesWorkerQueue } from '../../common/worker-queues';
import { locationSupportsWorkload } from '../../common/location/location-capability';
import Redis from 'ioredis';
import { buildRedisOptions } from '../../common/redis/redis-options';
import {
  MonitorService,
  MonitorAggregationBusyError,
  isForeignKeyViolation,
  CheckInterruptedError,
} from '../monitor.service';
import { MonitorJobDataDto } from '../dto/monitor-job.dto';
import { MonitorExecutionResult } from '../types/monitor-result.type';
import {
  EXECUTE_MONITOR_JOB_NAME,
  monitorQueueName,
} from '../monitor.constants';
import { HeartbeatService } from '../../common/heartbeat/heartbeat.service';
import { DbService } from '../../db/db.service';
import { ExecutionCapacityError } from '../../execution/services/execution-admission.service';
import {
  registerIntakeStopper,
  stopIntake,
} from '../../common/shutdown-intake';
import { deferForCapacity } from '../../common/capacity-deferral';
import { getErrorMessage } from '../../common/validation';
import { TIMEOUTS } from '../../common/constants/timeouts.constants';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { getDatabasePoolMax } from '../../db/db-pool';
import { captureJobFailure } from '../../common/sentry-reporter';

/** How many times a skipped group's closure waits (about a minute each) for the aggregation lease. */
const MAX_AGGREGATION_BUSY_RETRIES = 30;

/** A scheduled check queued longer than max(3 x frequency, this floor) is stale and is skipped, not run late. */
const STALE_CHECK_FLOOR_MS = 3 * 60 * 1000;

/** Synthetic monitors never run more often than this (mirrors the app scheduler's clamp). */
const SYNTHETIC_MIN_FREQUENCY_MINUTES = 5;

/** Excludes the cycle's synthetic deadline row, which shares the key but is not a check's result. */
const realResultOnly = sql`${schema.monitorResults.details} ->> 'synthetic' is distinct from 'true'`;

/** A real result that could not be saved or kept for a retry; the final-failure handler must not record it as downtime. */
export class ResultNotKeptError extends UnrecoverableError {}

/**
 * Dynamically creates BullMQ Workers for regional monitor queues.
 *
 * Monitors MUST run in their specified location for accurate latency data.
 * There is no global/fallback queue for monitors.
 *
 * This service creates Workers at runtime, bypassing the compile-time constraint
 * of NestJS @Processor decorators. Each Worker delegates to MonitorService.
 */
const lateRunKey = (job: Job<MonitorJobDataDto>): string =>
  `monitor:late-run:${job.data.monitorId}:${job.data.executionLocation ?? 'all'}`;

@Injectable()
export class MonitorDynamicWorkerService
  implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger('MonitorDynamicWorkerService');
  private readonly workers = new Map<string, Worker>();
  private readonly activeQueueNames = new Set<string>();
  // Leave work budget for execution and lease renewal; all regional queues share this limit.
  private readonly monitorConcurrency = Math.max(
    1,
    Math.min(10, getDatabasePoolMax() - 2),
  );
  private activeChecks = 0;
  private readonly waitingChecks: Array<() => void> = [];
  private connection: Redis | null = null;
  private subscriber: Redis | null = null;
  private workerLocation = 'local';
  private shuttingDown = false;
  private refreshPromise: Promise<void> = Promise.resolve();
  private discoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly monitorService: MonitorService,
    private readonly configService: ConfigService,
    private readonly heartbeatService: HeartbeatService,
    private readonly dbService: DbService,
  ) {}

  async onModuleInit(): Promise<void> {
    registerConsumer(() => this.workers.values());
    registerIntakeStopper(() => {
      this.shuttingDown = true;
      return Promise.allSettled(
        Array.from(this.workers.values()).map((w) => w.pause(true)),
      );
    });
    this.workerLocation = this.configService
      .get<string>('WORKER_LOCATION', 'local')
      .toLowerCase();

    if (!consumesWorkerQueue('monitor')) {
      this.logger.log(
        'WORKER_QUEUES excludes "monitor": monitor queues will not be consumed',
      );
      return;
    }

    this.connection = this.createRedisConnection();

    const enabledQueues = await this.getQueueNames(this.workerLocation);
    const queueNames =
      enabledQueues ??
      (this.workerLocation === 'local'
        ? await this.discoverQueues()
        : [monitorQueueName(this.workerLocation)]);
    if (enabledQueues === null && queueNames.length === 0) {
      queueNames.push(monitorQueueName('local'));
    }

    for (const queueName of queueNames) {
      this.createWorkerForQueue(queueName);
    }

    this.subscribeToQueueRefresh();
    this.scheduleDiscoveryRetry();
  }

  async onModuleDestroy(): Promise<void> {
    // This module is destroyed before the executor's: stop every consumer now so none refills the drain.
    await stopIntake();
    this.shuttingDown = true;
    this.flushStaleSkips();
    this.heartbeatService.removeQueues(Array.from(this.activeQueueNames));
    if (this.discoveryRetryTimer) {
      clearTimeout(this.discoveryRetryTimer);
      this.discoveryRetryTimer = null;
    }

    if (this.subscriber) {
      // Pub/sub has no jobs to drain; Redis commands can wait forever offline.
      this.subscriber.disconnect();
      this.subscriber = null;
    }

    await Promise.allSettled(
      Array.from(this.workers.values()).map((w) => w.pause(true)),
    );
  }

  /**
   * Closing waits for the active check. It runs after the executor's drain (which counts checks as
   * in flight), so the drain clock starts at SIGTERM and checks get the drain window to finish.
   */
  async onApplicationShutdown(): Promise<void> {
    // A refresh may be closing a disabled worker (waiting for its run); that wait must not delay the drain.
    await this.refreshPromise;
    await Promise.allSettled(
      Array.from(this.workers.values()).map((w) => w.close()),
    );
    this.workers.clear();
    this.activeQueueNames.clear();

    if (this.connection) {
      await this.connection.quit().catch(() => {});
      this.connection = null;
    }
  }

  /**
   * Create a BullMQ Worker for a single queue and register event handlers.
   */
  private createWorkerForQueue(queueName: string): void {
    if (
      this.shuttingDown ||
      !this.connection ||
      this.activeQueueNames.has(queueName)
    )
      return;

    const worker = new Worker(
      queueName,
      async (job: Job<MonitorJobDataDto>) => {
        if (this.activeChecks >= this.monitorConcurrency) {
          await new Promise<void>((resolve) =>
            this.waitingChecks.push(resolve),
          );
        } else {
          this.activeChecks++;
        }
        try {
          return await this.processJob(job);
        } finally {
          const next = this.waitingChecks.shift();
          if (next) next();
          else this.activeChecks--;
        }
      },
      {
        // BullMQ creates and closes its own blocking connection. The service
        // owns this shared command connection and closes it during shutdown.
        connection: this.connection,
        concurrency: this.monitorConcurrency,
        // A synthetic check may run 5 minutes plus pod startup and artifact
        // extraction; keep the lock comfortably above that so a slow check is
        // not reported as stalled and rerun.
        lockDuration: TIMEOUTS.MONITOR_LOCK_DURATION_MS,
        stalledInterval: 30000,
        maxStalledCount: 2,
        metrics: { maxDataPoints: 60 },
      },
    );

    worker.on('failed', (job: Job | undefined, error: Error) => {
      // A crashed run rethrows its message, which can quote customer run output.
      this.logger.error(
        `[${queueName}] monitor job ${job?.id || 'unknown'} failed (${error.name})`,
      );
      this.logger.error(
        `[run-output] [${queueName}] monitor job ${job?.id || 'unknown'} failed: ${error.message}`,
        error.stack,
      );
      captureJobFailure(job, error);

      // When the job has exhausted all retries and is part of a distributed
      // execution group, generate an error MonitorResult so the aggregation
      // group can still contain a result for every expected location.
      // Without this, one failed location would stall aggregation for the
      // entire execution cycle.
      if (job?.data) {
        this.handleFinalJobFailure(job as Job<MonitorJobDataDto>, error).catch(
          (err) => {
            this.logger.error(
              `[${queueName}] failed to record error result for job ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          },
        );
      }
    });

    worker.on('error', (error: Error) => {
      this.logger.error(
        `[${queueName}] worker error: ${error.message}`,
        error.stack,
      );
    });

    this.workers.set(queueName, worker);
    this.activeQueueNames.add(queueName);
    this.heartbeatService.addQueues([queueName]);
    this.logger.log(
      `Registered dynamic monitor worker for queue: ${queueName}`,
    );
  }

  private async removeWorkerForQueue(queueName: string): Promise<void> {
    const worker = this.workers.get(queueName);
    if (!worker) return;

    this.heartbeatService.removeQueues([queueName]);
    try {
      await worker.close();
    } catch (error) {
      this.logger.warn(
        `Failed to close dynamic monitor worker for ${queueName}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    this.workers.delete(queueName);
    this.activeQueueNames.delete(queueName);
    this.logger.log(`Removed dynamic monitor worker for queue: ${queueName}`);
  }

  /**
   * Subscribe to Redis Pub/Sub channel for queue-refresh events.
   * When the App adds/removes locations, it publishes to this channel
   * so workers can discover and subscribe to newly created queues.
   */
  private subscribeToQueueRefresh(): void {
    if (!this.connection) return;

    const subscriber = this.connection.duplicate();
    this.subscriber = subscriber;
    const subscribe = () => {
      if (this.shuttingDown) return;
      subscriber
        .subscribe('supercheck:queue-refresh')
        .then(() => this.handleQueueRefresh())
        .catch((err) => {
          this.logger.error(
            `Failed to refresh queue subscription: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    };
    // Reconcile after subscription acknowledgement to recover missed messages.
    subscriber.on('ready', subscribe);
    if (subscriber.status === 'ready') subscribe();
    subscriber.on('error', (err: Error) => {
      this.logger.warn(`Queue-refresh Redis error: ${err.message}`);
    });

    this.subscriber.on('message', (_channel: string, message: string) => {
      this.handleQueueRefresh(message).catch((err) => {
        this.logger.error(
          `Error handling queue refresh: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });
  }

  /** Reconcile enabled queues in notification order. */
  private handleQueueRefresh(message?: string): Promise<void> {
    const refresh = this.refreshPromise.then(() => this.refreshQueues(message));
    // A failed refresh must not block subsequent notifications.
    this.refreshPromise = refresh.catch(() => {});
    return refresh;
  }

  private async refreshQueues(message?: string): Promise<void> {
    if (this.shuttingDown) return;
    // The DB wins over delayed snapshots; messages remain useful during an outage.
    let newQueues = await this.getQueueNames(this.workerLocation);
    if (newQueues === null && message) {
      try {
        const parsed = JSON.parse(message) as { locationCodes?: string[] };
        if (
          Array.isArray(parsed?.locationCodes) &&
          parsed.locationCodes.every((code) => typeof code === 'string')
        ) {
          newQueues = parsed.locationCodes
            .filter(
              (code) =>
                this.workerLocation === 'local' ||
                code.toLowerCase() === this.workerLocation,
            )
            .map((code) => monitorQueueName(code));
        }
      } catch {
        // An unreadable message cannot replace the last known queue set.
      }
    }
    if (this.shuttingDown || newQueues === null) return;
    const targetQueues = new Set(newQueues);
    let added = 0;
    for (const queueName of newQueues) {
      if (!this.activeQueueNames.has(queueName)) {
        this.createWorkerForQueue(queueName);
        added++;
      }
    }
    const removedQueues = Array.from(this.activeQueueNames).filter(
      (queueName) => !targetQueues.has(queueName),
    );
    if (removedQueues.length > 0) {
      await Promise.allSettled(
        removedQueues.map((queueName) => this.removeWorkerForQueue(queueName)),
      );
    }
    if (added > 0) {
      this.logger.log(`Queue refresh: added ${added} new monitor queue(s)`);
    }
    if (removedQueues.length > 0) {
      this.logger.log(
        `Queue refresh: removed ${removedQueues.length} stale monitor queue(s)`,
      );
    }
  }

  /** Reconcile periodically so DB outages and lost notifications recover. */
  private scheduleDiscoveryRetry(): void {
    let delay = 30_000;
    const attempt = () => {
      this.discoveryRetryTimer = null;
      if (this.shuttingDown) return;
      this.handleQueueRefresh()
        .catch((err) => {
          this.logger.warn(
            `Queue discovery failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          if (this.shuttingDown) return;
          delay = Math.min(delay * 2, 5 * 60_000);
          this.discoveryRetryTimer = setTimeout(attempt, delay);
        });
    };
    this.discoveryRetryTimer = setTimeout(attempt, delay);
  }

  private async processJob(
    job: Job<MonitorJobDataDto>,
  ): Promise<MonitorExecutionResult[]> {
    if (job.name !== EXECUTE_MONITOR_JOB_NAME) {
      this.logger.warn(`Unknown job name: ${job.name}`);
      throw new Error(`Unknown job name: ${job.name}`);
    }

    const jobLocation = job.data.executionLocation;

    if (await this.isStale(job)) {
      // No result, no downtime, no alert: the region leaves the group's expected set, as if it had no live worker.
      await this.closeSkippedGroup(job, true);
      return [];
    }

    if (jobLocation) {
      if ((job.data as { _regionDropped?: boolean })._regionDropped) {
        await this.closeSkippedGroup(job, true);
        return [];
      }
      if (
        (job.data as { _capacityGaveUp?: boolean; _groupSkipped?: boolean })
          ._capacityGaveUp ||
        (job.data as { _groupSkipped?: boolean })._groupSkipped
      ) {
        await this.closeSkippedGroup(job);
        return [];
      }
      // Also on a first start: a redelivered job (lock lost or crash before the ack) whose check already saved
      // its row must not probe the target again, bill a synthetic check twice or insert a second row.
      const findSaved = async () =>
        job.data.executionGroupId
          ? await this.dbService.db.query.monitorResults.findFirst({
              where: and(
                eq(schema.monitorResults.monitorId, job.data.monitorId),
                eq(
                  schema.monitorResults.executionGroupId,
                  job.data.executionGroupId,
                ),
                eq(schema.monitorResults.location, jobLocation),
                realResultOnly,
              ),
              orderBy: [desc(schema.monitorResults.checkedAt)],
            })
          : undefined;
      // A completed check whose result row failed to save is retried from the stored result, never re-run:
      // re-running would bill a synthetic check twice and could replace the failure that was observed.
      let saved: Awaited<ReturnType<typeof findSaved>>;
      let pending: MonitorExecutionResult | undefined;
      try {
        saved = await findSaved();
        pending =
          !saved && job.data.aggregationOnly ? pendingResultOf(job) : undefined;
        if (job.data.aggregationOnly && !saved && !pending)
          throw new Error(
            'Persisted monitor result unavailable for aggregation retry',
          );
        // Backstop for stale/misrouted jobs. Only on the execute path: a saved
        // result (aggregation retry) must always be allowed to finish, so revoking
        // a capability never discards results already produced.
        if (!saved && !pending)
          await this.assertBrowserCapability(job.data, jobLocation);
      } catch (error) {
        // A lookup that still fails on the last attempt means the check never ran: skip it like the ones below, so
        // an outage of our database is not recorded as downtime. A missing capability is a real answer, and a
        // finished check waiting to be saved is never dropped here.
        if (
          job.data.aggregationOnly ||
          error instanceof UnrecoverableError ||
          job.attemptsMade + 1 < (job.opts?.attempts ?? 1)
        )
          throw error;
        this.logger.warn(
          `Monitor ${job.data.monitorId} check skipped: ${getErrorMessage(error)}`,
        );
        await this.releaseLateRun(job);
        await this.closeSkippedGroup(job);
        return [];
      }
      const result = pending
        ? pending
        : saved
          ? {
              ...saved,
              details: saved.details ?? undefined,
              responseTimeMs: saved.responseTimeMs ?? undefined,
              testExecutionId: saved.testExecutionId ?? undefined,
              testReportS3Url: saved.testReportS3Url ?? undefined,
            }
          : await this.executeOrDefer(job, () =>
              this.monitorService.executeMonitor(job.data, jobLocation),
            );

      if (!result) {
        // null means the check was deliberately not run: the monitor is paused, billing is on hold, the
        // authorization lookup failed (never run a paid probe on unknown authorization), or there is no
        // entitlement or allowance. None says anything about the target, so close the group or cycle instead
        // of letting its deadline record this region as down.
        // No check ran, so a late-run claim this job won must not hold back the next stale job.
        await this.releaseLateRun(job);
        await this.closeSkippedGroup(job);
        return [];
      }

      try {
        await this.monitorService.saveDistributedMonitorResult(result, {
          executionGroupId: job.data.executionGroupId,
          expectedLocations: job.data.expectedLocations,
          ...(job.data.monitorCycle ? { monitorCycle: true } : {}),
          ...(saved ? { persisted: true } : {}),
        });
      } catch (error) {
        if (error instanceof MonitorAggregationBusyError) {
          await job.updateData({ ...job.data, aggregationOnly: true });
          await job.moveToDelayed(Date.now() + error.retryAfterMs, job.token);
          throw new DelayedError();
        }
        // The check already ran (and a synthetic one was billed): a retry would run it again. Keep the result
        // for a save-only retry when a group id lets that retry see an inserted row; otherwise fail for good.
        // The 'failed' handler logs and captures the failure.
        const kept =
          !!saved ||
          (!!job.data.executionGroupId &&
            (await job
              .updateData({
                ...job.data,
                aggregationOnly: true,
                _pendingResult: result,
              })
              .then(() => true)
              .catch(() => false)));
        if (!kept)
          throw new ResultNotKeptError(
            `Monitor ${job.data.monitorId} result could not be saved and will not be re-run: ${getErrorMessage(error)}`,
          );
        throw error;
      }

      return [result];
    }

    // Legacy/single queue mode: the job runs from this worker's own location.
    await this.assertBrowserCapability(job.data, this.workerLocation);
    const results =
      (await this.executeOrDefer(job, () =>
        this.monitorService.executeMonitorWithLocations(job.data),
      )) ?? [];
    // Saved inside the job (not a fire-and-forget 'completed' listener) so a failure is surfaced. The
    // check already ran (a synthetic one is billed), so a failed save must not re-run it: fail for good.
    if (results.length > 0) {
      try {
        await this.monitorService.saveMonitorResults(results, {
          rethrow: true,
          // A location whose check was interrupted has no result and must not count as down.
          expectedLocations: results.map((result) => result.location),
        });
      } catch (error) {
        // The monitor row is already purged (foreign key violation): terminal, nothing to keep or retry.
        if (isForeignKeyViolation(error)) {
          this.logger.log(
            `Monitor ${job.data.monitorId} was purged; dropping its check result`,
          );
          return [];
        }
        throw new ResultNotKeptError(
          `Monitor ${job.data.monitorId} result could not be saved and will not be re-run: ${getErrorMessage(error)}`,
        );
      }
    }
    return results;
  }

  /**
   * True for a scheduled check on its first start that waited in the queue past its bound (a saturated or
   * returning worker). Manual runs, retries, deferrals and resumed closures are never stale.
   */
  private staleSkips = 0;
  private staleFlushTimer: ReturnType<typeof setTimeout> | null = null;

  /** The worker exposes no metrics, so a burst (clock skew, saturation) is surfaced as one warning a minute. */
  private reportStaleSkip(): void {
    this.staleSkips++;
    if (this.staleFlushTimer) return;
    this.staleFlushTimer = setTimeout(() => this.flushStaleSkips(), 60_000);
    this.staleFlushTimer.unref();
  }

  private flushStaleSkips(): void {
    if (this.staleFlushTimer) clearTimeout(this.staleFlushTimer);
    this.staleFlushTimer = null;
    if (this.staleSkips === 0) return;
    this.logger.warn(
      `${this.staleSkips} stale monitor checks skipped in the last minute: check worker clock skew or queue saturation`,
    );
    this.staleSkips = 0;
  }

  private async isStale(job: Job<MonitorJobDataDto>): Promise<boolean> {
    const data = job.data;
    if (
      !data.scheduledCheck ||
      (job.attemptsStarted ?? 1) > 1 ||
      typeof job.timestamp !== 'number'
    )
      return false;
    const ageMs = Date.now() - job.timestamp;
    // Base the bound on the interval the scheduler really uses, not a stored value it clamps.
    const frequency =
      data.type === 'synthetic_test'
        ? Math.max(data.frequencyMinutes ?? 0, SYNTHETIC_MIN_FREQUENCY_MINUTES)
        : (data.frequencyMinutes ?? 0);
    const boundMs = Math.max(3 * frequency * 60_000, STALE_CHECK_FLOOR_MS);
    const stale = ageMs > boundMs;
    // A closed cycle already has its outcome (closure wrote it) and ignores a late result, so running this check at
    // any age would only add a diagnostic row (and bill a synthetic probe).
    if (await this.isCycleSettled(data)) {
      if (!stale) {
        // Routine for a slow region, not saturation: not part of the stale-skip warning.
        this.logger.debug(
          `Skipping check ${data.monitorId}: cycle ${data.executionGroupId} already closed`,
        );
        return true;
      }
    } else if (
      !stale ||
      // Without a settled cycle only a check already superseded by a newer real result is dropped; otherwise it
      // runs late, so a backlog does not by itself freeze status. The first late run supersedes the rest; the claim
      // makes that hold when concurrent jobs check for a newer result before any of them has written one.
      (!(await this.hasNewerResult(job)) &&
        (await this.claimLateRun(job, boundMs)))
    ) {
      return false;
    }
    this.logger.log(
      `Skipping stale monitor check ${data.monitorId}: queued ${Math.round(ageMs / 1000)}s, bound ${Math.round(boundMs / 1000)}s`,
    );
    this.reportStaleSkip();
    return true;
  }

  private async isCycleSettled(data: MonitorJobDataDto): Promise<boolean> {
    if (!data.monitorCycle || !data.executionGroupId) return false;
    const [cycle] = await this.dbService.db
      .select({ status: schema.monitorCycles.status })
      .from(schema.monitorCycles)
      .where(eq(schema.monitorCycles.id, data.executionGroupId))
      .limit(1)
      .catch(() => []);
    return !!cycle && cycle.status !== 'open';
  }

  private readonly lateRunClaimTimeoutMs = 2_000;

  /**
   * One late run per monitor and region while a backlog drains: true for the first stale job only. Without Redis
   * (or on an error) the check runs, so a claim failure never silences a monitor.
   */
  private async claimLateRun(
    job: Job<MonitorJobDataDto>,
    boundMs: number,
  ): Promise<boolean> {
    // ioredis queues commands while disconnected: a SET here would wait out the whole outage and hold the check,
    // so an unready connection runs the check instead of claiming.
    if (!this.connection || this.connection.status !== 'ready') return true;
    const key = lateRunKey(job);
    let timer: NodeJS.Timeout | undefined;
    try {
      // A ready socket can still go half-open after the SET is written; never let the claim hold the check.
      const reply = await Promise.race([
        this.connection.set(key, job.id ?? '1', 'PX', boundMs, 'NX'),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(
            () => resolve('timeout'),
            this.lateRunClaimTimeoutMs,
          );
        }),
      ]);
      return reply === 'timeout' || reply === 'OK';
    } catch {
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Drop this job's late-run claim (only if it still holds it); best effort, bounded like the claim. */
  private async releaseLateRun(job: Job<MonitorJobDataDto>): Promise<void> {
    if (!this.connection || this.connection.status !== 'ready' || !job.id)
      return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.connection
        .eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0",
          1,
          lateRunKey(job),
          job.id,
        )
        .catch(() => 0),
      new Promise((resolve) => {
        timer = setTimeout(resolve, this.lateRunClaimTimeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /** A real result checked after this job was queued, from the job's region (any region for a legacy all-region job). */
  private async hasNewerResult(job: Job<MonitorJobDataDto>): Promise<boolean> {
    const location = job.data.executionLocation;
    const [row] = await this.dbService.db
      .select({ id: schema.monitorResults.id })
      .from(schema.monitorResults)
      .where(
        and(
          eq(schema.monitorResults.monitorId, job.data.monitorId),
          gt(schema.monitorResults.checkedAt, new Date(job.timestamp)),
          ...(location ? [eq(schema.monitorResults.location, location)] : []),
          realResultOnly,
        ),
      )
      .limit(1)
      .catch(() => []); // unknown: run the check rather than risk a silent gap
    return !!row;
  }

  /**
   * Persists the flags that tell the final-failure handler this check was skipped, not failed. They are already
   * set on the in-memory job, so a failed write (typically a lost job lock) is only logged: failing here would
   * abandon the closure after capacity was forfeited, and a retry could then record downtime.
   */
  private async rememberFlags(job: Job<MonitorJobDataDto>): Promise<void> {
    await job.updateData(job.data).catch((error: unknown) => {
      this.logger.warn(
        `Could not persist skip flags for monitor ${job.data.monitorId}: ${getErrorMessage(error)}`,
      );
    });
  }

  /** Jobs whose skipped group was already closed in this attempt, so it is not closed twice. */
  private readonly closedSkippedGroups = new WeakSet<object>();

  /** A check that never ran must not leave its cycle to be closed with a false failure. */
  private async abortCycleOf(job: Job<MonitorJobDataDto>): Promise<void> {
    if (!job.data.monitorCycle || !job.data.executionGroupId) return;
    await this.monitorService
      .abortMonitorCycle(job.data.executionGroupId)
      .catch((error) =>
        this.logger.error(
          `Could not abort cycle ${job.data.executionGroupId}: ${getErrorMessage(error)}`,
        ),
      );
  }

  /**
   * Runs the check, or re-queues it when the organization's execution slot is
   * occupied so the wait is never recorded as a monitor failure.
   */
  private async executeOrDefer<T>(
    job: Job<MonitorJobDataDto>,
    execute: () => Promise<T>,
  ): Promise<T | null> {
    try {
      return await execute();
    } catch (error) {
      const { monitorId, executionGroupId, executionLocation } = job.data;
      const interrupted = error instanceof CheckInterruptedError;
      if (interrupted)
        this.logger.warn(
          `Monitor ${monitorId} check skipped: ${error.message}`,
        );
      else if (!(error instanceof ExecutionCapacityError)) throw error;
      if (
        interrupted ||
        (job.data.monitorCycle && executionGroupId && executionLocation)
      ) {
        // Only this region has no result; the others still count. Whether they may change the status without it is
        // decided when the group is judged. The last region left aborts it.
        await this.closeSkippedGroup(job, true);
        return null;
      }
      return deferForCapacity(
        job,
        async (reason) => {
          this.logger.error(
            `Monitor ${job.data.monitorId} check dropped: ${reason}`,
          );
          // Remember why, so the final-failure handler does not turn "never got a slot" into downtime.
          job.data = { ...job.data, _capacityGaveUp: true } as never;
          await this.rememberFlags(job);
          await this.closeSkippedGroup(job);
        },
        error,
      );
    }
  }

  /**
   * Final-failure variant of closeSkippedGroup: the job has already failed, so it cannot be delayed and
   * retried. One attempt; if it fails, the cycle deadline settles the region.
   */
  private async closeGroupAfterFailure(
    job: Job<MonitorJobDataDto>,
  ): Promise<void> {
    const { monitorId, executionGroupId, monitorCycle } = job.data;
    if (!executionGroupId) return;
    try {
      await this.monitorService.skipDistributedMonitorGroup(
        monitorId,
        executionGroupId,
        !!monitorCycle,
      );
    } catch (error) {
      this.logger.warn(
        `Could not close group ${executionGroupId} for ${monitorId} after a final failure; the cycle deadline will settle it: ${getErrorMessage(error)}`,
      );
    }
  }

  private async closeSkippedGroup(
    job: Job<MonitorJobDataDto>,
    stale = false,
  ): Promise<void> {
    const { monitorId, executionGroupId, monitorCycle } = job.data;
    if (!executionGroupId || (stale && !job.data.executionLocation)) return;
    // The capacity path closes the group and then reports "skipped" to processJob, which closes it again.
    if (this.closedSkippedGroups.has(job)) return;
    const flags = job.data as {
      _capacityGaveUp?: boolean;
      _groupSkipped?: boolean;
    };
    const flag = stale ? '_regionDropped' : '_groupSkipped';
    if (
      !flags._capacityGaveUp &&
      !flags._groupSkipped &&
      !(job.data as unknown as Record<string, unknown>)[flag]
    ) {
      job.data = { ...job.data, [flag]: true };
      await this.rememberFlags(job);
    }
    try {
      if (stale) {
        await this.monitorService.dropStaleRegion(
          monitorId,
          executionGroupId,
          job.data.executionLocation as string,
          !!monitorCycle,
          job.data.expectedLocations,
        );
      } else {
        await this.monitorService.skipDistributedMonitorGroup(
          monitorId,
          executionGroupId,
          !!monitorCycle,
        );
      }
      this.closedSkippedGroups.add(job);
    } catch (error) {
      // A busy lease or an outage of the database or Redis: wait it out, but not forever. A plain failure here
      // would use up the job's few attempts in seconds, leave the cycle open, and let its deadline record a
      // false down for a region that was only skipped. Past the cap the job fails
      // for good, and its final-failure handler (the group is marked skipped) aborts the cycle without
      // recording downtime.
      const retries =
        ((job.data as { _aggregationBusyRetries?: number })
          ._aggregationBusyRetries ?? 0) + 1;
      if (retries > MAX_AGGREGATION_BUSY_RETRIES) {
        throw new UnrecoverableError(
          `Monitor aggregation stayed busy for ${MAX_AGGREGATION_BUSY_RETRIES} attempts; giving up on closing the skipped group`,
        );
      }
      job.data = { ...job.data, _aggregationBusyRetries: retries } as never;
      await job.updateData(job.data);
      const delayMs =
        error instanceof MonitorAggregationBusyError
          ? error.retryAfterMs
          : 60_000;
      if (!(error instanceof MonitorAggregationBusyError)) {
        this.logger.warn(
          `Closing skipped group for monitor ${monitorId} failed (attempt ${retries}): ${getErrorMessage(error)}`,
        );
      }
      await job.moveToDelayed(Date.now() + delayMs, job.token);
      throw new DelayedError();
    }
  }

  /**
   * Synthetic (Playwright) monitors run in this worker, so the job's effective
   * execution location must support browser execution. HTTP/ping/port/SSL
   * monitors are never checked. A revoked capability fails the job permanently
   * (UnrecoverableError) so handleFinalJobFailure still completes aggregation
   * with an error result; a DB error throws a normal error and retries.
   */
  private async assertBrowserCapability(
    data: MonitorJobDataDto,
    executionLocation: string,
  ): Promise<void> {
    if (data.type !== 'synthetic_test') return;
    const allowed = await locationSupportsWorkload(
      this.dbService,
      executionLocation,
      'browser',
    );
    if (!allowed) {
      throw new UnrecoverableError(
        `Browser checks are not available in location "${executionLocation}"`,
      );
    }
  }

  /**
   * Generate an error MonitorResult for a job that failed after all retries.
   * This ensures the distributed aggregation gate can still complete —
   * without it, the persisted group never contains every expected location.
   *
   * If processJob() already persisted a real result (e.g. the probe
   * succeeded but aggregation threw), resume aggregation without overwriting it.
   */
  private async handleFinalJobFailure(
    job: Job<MonitorJobDataDto>,
    error: Error,
  ): Promise<void> {
    const {
      executionGroupId,
      executionLocation,
      expectedLocations,
      monitorId,
    } = job.data;

    if (!executionGroupId || !executionLocation) return;

    // The check never ran because the organization's slot stayed busy. That says nothing about the
    // monitored service, so it must not be recorded as a failed check.
    // A dropped region aborts its cycle only as a last resort, once the job has failed for good.
    const dropped = (job.data as { _regionDropped?: boolean })._regionDropped;
    if (dropped && (await job.getState()) !== 'failed') return;
    if (
      (job.data as { _capacityGaveUp?: boolean })._capacityGaveUp ||
      (job.data as { _groupSkipped?: boolean })._groupSkipped ||
      dropped
    ) {
      this.logger.warn(
        `Monitor ${monitorId}/${executionLocation} not recorded: the check was skipped, not failed`,
      );
      await this.abortCycleOf(job);
      return;
    }

    // Stalled recovery and unrecoverable errors can fail permanently before
    // attemptsMade reaches attempts. Never synthesize an error for a retry.
    if ((await job.getState()) !== 'failed') return;

    // Check whether a real result for this location + execution group
    // was already persisted by processJob() before it threw.
    const findStored = () =>
      this.dbService.db.query.monitorResults.findFirst({
        where: and(
          eq(schema.monitorResults.monitorId, monitorId),
          eq(schema.monitorResults.executionGroupId, executionGroupId),
          eq(schema.monitorResults.location, executionLocation),
          realResultOnly,
        ),
      });
    const existing = await findStored();

    if (existing) {
      this.logger.log(
        `Skipping synthetic error for ${monitorId}/${executionLocation}: ` +
          `real result already persisted (executionGroupId=${executionGroupId})`,
      );
    }

    // The check ran but its result was lost with the job data: a synthetic down row would misreport it.
    if (!existing && error instanceof ResultNotKeptError) {
      this.logger.warn(
        `Monitor ${monitorId}/${executionLocation} result was lost; closing the group without recording downtime`,
      );
      await this.closeGroupAfterFailure(job);
      return;
    }

    // Only saving failed: record the check's real outcome, not a synthetic error that reads as downtime.
    const pending = existing ? undefined : pendingResultOf(job);
    const errorResult: MonitorExecutionResult = existing
      ? {
          ...existing,
          details: existing.details ?? undefined,
          responseTimeMs: existing.responseTimeMs ?? undefined,
          testExecutionId: existing.testExecutionId ?? undefined,
          testReportS3Url: existing.testReportS3Url ?? undefined,
        }
      : {
          monitorId,
          location: executionLocation,
          status: 'error',
          checkedAt: new Date(),
          isUp: false,
          details: {
            errorMessage: `Worker execution failed after ${job.attemptsMade} attempt(s): ${error.message.startsWith('Failed query:') ? 'the result could not be saved' : error.message}`,
            // Outside the one-real-row-per-region index, so a late real result from a stalled worker still lands.
            workerFailure: true,
          },
        };

    const save = (result: MonitorExecutionResult, persisted: boolean) =>
      this.monitorService.saveDistributedMonitorResult(result, {
        executionGroupId,
        expectedLocations,
        ...(job.data.monitorCycle ? { monitorCycle: true } : {}),
        ...(persisted ? { persisted: true } : {}),
      });
    try {
      if (pending) {
        try {
          await save(pending, false);
          return;
        } catch (pendingError) {
          if (pendingError instanceof MonitorAggregationBusyError)
            throw pendingError;
          // The row may have been inserted before a later step threw: finish from it, never add an error row.
          if (await findStored()) {
            await save(pending, true);
            return;
          }
          // The stored result itself cannot be saved. An up result must not become a down error row; a down
          // result stays visible as one, which still lets the group close.
          if (pending.isUp) {
            this.logger.warn(
              `Stored up result for ${monitorId}/${executionLocation} could not be saved, closing the group without recording downtime: ${getErrorMessage(pendingError)}`,
            );
            await this.closeGroupAfterFailure(job);
            return;
          }
          this.logger.warn(
            `Stored result for ${monitorId}/${executionLocation} could not be saved, recording an error result: ${getErrorMessage(pendingError)}`,
          );
        }
      }
      await save(errorResult, !!existing);
    } catch (aggregationError) {
      if (!(aggregationError instanceof MonitorAggregationBusyError))
        throw aggregationError;
      await job.updateData({ ...job.data, aggregationOnly: true });
      await job.retry('failed');
    }
  }

  /**
   * Get queue names based on worker location.
   * No global queue for monitors — all are location-specific.
   */
  private async getQueueNames(location: string): Promise<string[] | null> {
    const dbCodes = await this.fetchEnabledLocationCodes();
    if (dbCodes === null) return null;
    if (location === 'local') {
      return dbCodes.map((code) => monitorQueueName(code));
    }
    return dbCodes.some((code) => code.toLowerCase() === location)
      ? [monitorQueueName(location)]
      : [];
  }

  /**
   * Fetch enabled location codes directly from the DB.
   * Covers locations that exist in the database but have no Redis :meta key yet
   * (e.g. newly created locations that haven't had a job enqueued since last Redis flush).
   * Returns null when the database cannot be read so callers do not treat an
   * outage as "every location is disabled".
   */
  private async fetchEnabledLocationCodes(): Promise<string[] | null> {
    try {
      const rows = await this.dbService.db.execute(
        sql`SELECT code FROM locations WHERE is_enabled = true`,
      );
      return (rows as unknown as Array<{ code: string }>).map((r) => r.code);
    } catch (error) {
      this.logger.warn(
        `Failed to fetch location codes from DB: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async discoverQueues(): Promise<string[]> {
    if (!this.connection) {
      return [];
    }

    try {
      const queueNames = new Set<string>();
      let cursor = '0';

      do {
        const [nextCursor, keys] = await this.connection.scan(
          cursor,
          'MATCH',
          'bull:monitor-*:meta',
          'COUNT',
          '100',
        );

        cursor = nextCursor;

        for (const key of keys) {
          const match = /^bull:(.+):meta$/.exec(key);
          const queueName = match?.[1];

          // Exclude non-execution queues (monitor-scheduler is processed by the App, not workers)
          if (!queueName || queueName === 'monitor-scheduler') {
            continue;
          }

          queueNames.add(queueName);
        }
      } while (cursor !== '0');

      return Array.from(queueNames).sort();
    } catch (error) {
      this.logger.error(
        `Failed to discover monitor queues: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  private createRedisConnection(): Redis {
    return new Redis(buildRedisOptions(this.configService));
  }
}

/** The executed-but-unsaved result kept on the job by a failed save, with its dates revived from JSON. */
function pendingResultOf(
  job: Job<MonitorJobDataDto>,
): MonitorExecutionResult | undefined {
  const pending = job.data._pendingResult;
  return pending
    ? { ...pending, checkedAt: new Date(pending.checkedAt) }
    : undefined;
}

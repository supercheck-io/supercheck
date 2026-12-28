/**
 * Queue Alerting Service
 *
 * Monitors BullMQ queue health and sends alerts when thresholds are exceeded.
 * Tracks queue depth, wait times, failure rates, and processing times.
 *
 * Configuration:
 * - Set `QUEUE_ALERT_SLACK_WEBHOOK_URL` to receive Slack notifications (Recommended).
 *   For Discord, use the channel webhook URL with `/slack` appended (Discord's Slack-compatible endpoint).
 * - Set `QUEUE_ALERT_WEBHOOK_URL` for generic JSON webhooks.
 *
 * Alert Types:
 * - QUEUE_DEPTH_HIGH: Queue has too many waiting/delayed jobs (>70% warning, >90% critical)
 * - WAIT_TIME_HIGH: Jobs waiting too long, or scheduled jobs overdue because nothing runs them (>15m warning, >45m critical)
 * - FAILURE_RATE_HIGH: High failure percentage (>5% warning, >15% critical)
 * - PROCESSING_TIME_HIGH: Slow processing (>15m warning, >30m critical)
 * - QUEUE_STALLED: An active job ran past its queue's timeout, or BullMQ reported it stalled
 * - QUEUE_CHECK_FAILED: No queue could be read for 5 minutes, usually because Redis is down
 *
 * Thresholds can be customized via environment variables (see config defaults).
 */

import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Metrics, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { v4 as uuidv4 } from 'uuid';
import {
  QueueMetrics,
  QueueAlert,
  QueueAlertType,
  AlertSeverity,
  QueueAlertingConfig,
  QueueAlertingState,
  DEFAULT_QUEUE_ALERTING_CONFIG,
} from './queue-alerting.types';
import { executeWithRetry } from '../common/utils/retry.util';
import { PLAYWRIGHT_QUEUE } from '../execution/constants';
import { buildRedisOptions } from '../common/redis/redis-options';
import { TIMEOUTS } from '../common/constants/timeouts.constants';

/**
 * Static queues that always exist regardless of enabled locations.
 */
const STATIC_MONITORED_QUEUES = [
  PLAYWRIGHT_QUEUE,
  'k6-global',
  'job-scheduler',
  'monitor-scheduler',
  'data-lifecycle-cleanup',
  'data-lifecycle-urgent',
  'status-page-jobs',
  'sre-incident-renotify',
  'mobile-push',
  'sre-alert-triage',
  'deletion-purge',
];

const DYNAMIC_QUEUE_PREFIXES = ['k6-', 'monitor-'];

const MINUTE_MS = 60_000;
// Workers keep 60 one-minute points (`metrics: { maxDataPoints: 60 }`).
const METRICS_MAX_MINUTES = 60;
// Active jobs read from each end of the active list per check.
const ACTIVE_JOB_SAMPLE = 5;
const STALL_GRACE_MS = 5 * MINUTE_MS;
const CHECK_FAILED_AFTER_MS = 5 * MINUTE_MS;
const CHECK_FAILED_KEY = 'all queues:QUEUE_CHECK_FAILED';
// BullMQ scores a delayed job as its due time in ms times this, plus a sequence number.
const DELAYED_SCORE_FACTOR = 0x1000;
// Below this many finished jobs a single failure would read as a high rate.
const MIN_FINISHED_FOR_FAILURE_RATE = 5;

/**
 * Jobs finished in the last `windowMinutes` minutes, from BullMQ metrics.
 * BullMQ only advances the data list when a job finishes: jobs in the minute of
 * `meta.prevTS` are pending (`count - prevCount`), and `data[i]` holds the
 * minute `i + 1` before it. Minutes outside the window are skipped, so a queue
 * that went quiet does not keep reporting its last burst.
 */
export function finishedInWindow(
  metrics: Metrics,
  windowMinutes: number,
  nowMs: number,
): number {
  const { count, prevTS, prevCount } = metrics.meta;
  if (!prevTS) return 0;
  // Clamped: worker and app clocks can disagree slightly.
  const staleMinutes = Math.max(
    0,
    Math.floor(nowMs / MINUTE_MS) - Math.floor(prevTS / MINUTE_MS),
  );
  if (staleMinutes >= windowMinutes) return 0;
  const points = metrics.data.slice(0, windowMinutes - 1 - staleMinutes);
  return (
    Math.max(0, count - prevCount) +
    points.reduce((sum, point) => sum + point, 0)
  );
}

/**
 * How long a job on this queue may stay active before it counts as stalled.
 * Monitor checks get their BullMQ lock plus grace (a check is about 5 minutes;
 * assumes one location's monitor queues per worker, since queues on one worker
 * share its check slots). Playwright, k6 and any other queue use the longest
 * run plus margin, so a long healthy run never alerts.
 */
export function stallLimitMs(queueName: string): number {
  if (queueName.startsWith('monitor-') && queueName !== 'monitor-scheduler') {
    return TIMEOUTS.MONITOR_LOCK_DURATION_MS + STALL_GRACE_MS;
  }
  return TIMEOUTS.STALLED_JOB_THRESHOLD_MS;
}

@Injectable()
export class QueueAlertingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueAlertingService.name);
  private redisClient: Redis;
  private queues: Map<string, Queue> = new Map();
  // Each Queue gets its own duplicated connection, which BullMQ does not close for us.
  private queueConnections: Map<string, Redis> = new Map();
  private config: QueueAlertingConfig;
  private state: QueueAlertingState;
  private checkInterval: NodeJS.Timeout | null = null;
  private healthCheckInProgress = false;
  private lastQueueReadAt = Date.now();
  /** Start of the current stretch in which queues could be read. */
  private queuesReadableSince = 0;
  // Per queue: last stalledCounter seen for each active job id, and when. BullMQ
  // never resets the counter, so only an increase means a new stall.
  private readonly seenStalledCounters = new Map<
    string,
    Map<string, { counter: number; seenAt: number }>
  >();
  // Per queue: since when this process has watched it. A rerun after this
  // (processedOn resets on rerun) is a stall that happened while watching.
  private readonly watchingSince = new Map<string, number>();
  private readonly metricsHistoryLimit = 60; // Keep 60 samples (1 hour at 1-minute intervals)

  constructor(private readonly configService: ConfigService) {
    this.config = this.loadConfig();
    this.state = {
      lastCheckTimestamp: null,
      activeAlerts: new Map(),
      alertHistory: [],
      metricsHistory: new Map(),
    };
  }

  async onModuleInit(): Promise<void> {
    if (!this.config.enabled) {
      this.logger.log('Queue alerting is disabled');
      return;
    }

    if (this.config.alertEmails?.length) {
      this.logger.warn(
        'QUEUE_ALERT_EMAILS is not supported; configure QUEUE_ALERT_SLACK_WEBHOOK_URL or QUEUE_ALERT_WEBHOOK_URL for delivery.',
      );
    }
    // Startup waits for Redis, so an outage it starts into needs its own watch.
    this.lastQueueReadAt = Date.now();
    this.checkInterval = setInterval(() => {
      void this.alertIfQueuesUnreadable();
    }, this.config.checkIntervalMs);
    try {
      await this.initializeRedis();
      await this.syncQueues();
    } finally {
      this.stopMonitoring();
    }
    this.startMonitoring();
    this.logger.log(
      `Queue alerting initialized with ${this.queues.size} queues`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    this.stopMonitoring();
    await this.cleanup();
  }

  /**
   * Load configuration from environment variables
   */
  private loadConfig(): QueueAlertingConfig {
    return {
      enabled:
        this.configService.get<string>('QUEUE_ALERTING_ENABLED', 'true') ===
        'true',
      checkIntervalMs: parseInt(
        this.configService.get<string>(
          'QUEUE_ALERTING_CHECK_INTERVAL_MS',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.checkIntervalMs),
        ),
        10,
      ),
      queueDepthWarningThreshold: parseInt(
        this.configService.get<string>(
          'QUEUE_DEPTH_WARNING_THRESHOLD',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.queueDepthWarningThreshold),
        ),
        10,
      ),
      queueDepthCriticalThreshold: parseInt(
        this.configService.get<string>(
          'QUEUE_DEPTH_CRITICAL_THRESHOLD',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.queueDepthCriticalThreshold),
        ),
        10,
      ),
      maxQueueDepth: parseInt(
        this.configService.get<string>(
          'MAX_QUEUE_DEPTH',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.maxQueueDepth),
        ),
        10,
      ),
      waitTimeWarningThresholdMs: parseInt(
        this.configService.get<string>(
          'QUEUE_WAIT_TIME_WARNING_MS',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.waitTimeWarningThresholdMs),
        ),
        10,
      ),
      waitTimeCriticalThresholdMs: parseInt(
        this.configService.get<string>(
          'QUEUE_WAIT_TIME_CRITICAL_MS',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.waitTimeCriticalThresholdMs),
        ),
        10,
      ),
      failureRateWarningThreshold: parseFloat(
        this.configService.get<string>(
          'QUEUE_FAILURE_RATE_WARNING',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.failureRateWarningThreshold),
        ),
      ),
      failureRateCriticalThreshold: parseFloat(
        this.configService.get<string>(
          'QUEUE_FAILURE_RATE_CRITICAL',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.failureRateCriticalThreshold),
        ),
      ),
      processingTimeWarningThresholdMs: parseInt(
        this.configService.get<string>(
          'QUEUE_PROCESSING_TIME_WARNING_MS',
          String(
            DEFAULT_QUEUE_ALERTING_CONFIG.processingTimeWarningThresholdMs,
          ),
        ),
        10,
      ),
      processingTimeCriticalThresholdMs: parseInt(
        this.configService.get<string>(
          'QUEUE_PROCESSING_TIME_CRITICAL_MS',
          String(
            DEFAULT_QUEUE_ALERTING_CONFIG.processingTimeCriticalThresholdMs,
          ),
        ),
        10,
      ),
      failureRateWindowMs: parseInt(
        this.configService.get<string>(
          'QUEUE_FAILURE_RATE_WINDOW_MS',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.failureRateWindowMs),
        ),
        10,
      ),
      alertCooldownMs: parseInt(
        this.configService.get<string>(
          'QUEUE_ALERT_COOLDOWN_MS',
          String(DEFAULT_QUEUE_ALERTING_CONFIG.alertCooldownMs),
        ),
        10,
      ),
      alertWebhookUrl: this.configService.get<string>(
        'QUEUE_ALERT_WEBHOOK_URL',
      ),
      alertEmails: this.configService
        .get<string>('QUEUE_ALERT_EMAILS', '')
        .split(',')
        .filter(Boolean),
      slackWebhookUrl: this.configService.get<string>(
        'QUEUE_ALERT_SLACK_WEBHOOK_URL',
      ),
    };
  }

  /**
   * Initialize Redis connection
   */
  private async initializeRedis(): Promise<void> {
    this.redisClient = new Redis(buildRedisOptions(this.configService));

    this.redisClient.on('error', (err) => {
      this.logger.error('Queue alerting Redis error:', err);
    });

    await this.redisClient.ping();
    this.logger.log('Queue alerting Redis connection established');
  }

  /**
   * Initialize queue connections
   */
  private async syncQueues(): Promise<void> {
    const monitoredQueues = await this.discoverQueueNames();
    const nextQueues = new Set(monitoredQueues);

    for (const [queueName, queue] of this.queues) {
      if (nextQueues.has(queueName)) {
        continue;
      }

      await queue.close().catch((error: unknown) => {
        this.logger.warn(
          `Failed to close queue ${queueName}: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      });
      this.queues.delete(queueName);
      this.closeQueueConnection(queueName);
      this.state.metricsHistory.delete(queueName);
      this.seenStalledCounters.delete(queueName);
      this.watchingSince.delete(queueName);
    }

    for (const queueName of monitoredQueues) {
      if (this.queues.has(queueName)) {
        continue;
      }

      try {
        const connection = this.redisClient.duplicate();
        connection.on('error', (err) =>
          this.logger.error(`Queue alerting Redis error (${queueName}):`, err),
        );
        const queue = new Queue(queueName, { connection });
        queue.on('error', (err) =>
          this.logger.error(`Queue alerting queue error (${queueName}):`, err),
        );
        this.queueConnections.set(queueName, connection);
        this.queues.set(queueName, queue);
        this.state.metricsHistory.set(queueName, []);
        this.logger.debug(`Initialized monitoring for queue: ${queueName}`);
      } catch (error) {
        this.logger.warn(
          `Failed to initialize queue ${queueName}: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      }
    }
  }

  private closeQueueConnection(queueName: string): void {
    const connection = this.queueConnections.get(queueName);
    this.queueConnections.delete(queueName);
    // The queue is closed already; disconnect does not wait for a reply a stuck socket may never send.
    connection?.disconnect();
  }

  private async discoverQueueNames(): Promise<string[]> {
    const queueNames = new Set<string>(STATIC_MONITORED_QUEUES);
    let cursor = '0';

    do {
      const [nextCursor, keys] = await this.redisClient.scan(
        cursor,
        'MATCH',
        'bull:*:meta',
        'COUNT',
        '200',
      );

      cursor = nextCursor;

      for (const key of keys) {
        const match = /^bull:(.+):meta$/.exec(key);
        const queueName = match?.[1];

        if (!queueName || !this.isMonitoredQueueName(queueName)) {
          continue;
        }

        queueNames.add(queueName);
      }
    } while (cursor !== '0');

    return Array.from(queueNames).sort();
  }

  private isMonitoredQueueName(queueName: string): boolean {
    return (
      STATIC_MONITORED_QUEUES.includes(queueName) ||
      DYNAMIC_QUEUE_PREFIXES.some((prefix) => queueName.startsWith(prefix))
    );
  }

  /**
   * Start the monitoring loop
   */
  private startMonitoring(): void {
    // Startup can wait for Redis; that time is over now.
    this.lastQueueReadAt = Date.now();
    this.logger.log(
      `Starting queue monitoring with ${this.config.checkIntervalMs}ms interval`,
    );

    // Run immediately on start
    this.runHealthCheck().catch((error) => {
      this.logger.error('Initial health check failed:', error);
    });

    // Set up interval
    this.checkInterval = setInterval(() => {
      this.runHealthCheck().catch((error) => {
        this.logger.error('Health check failed:', error);
      });
    }, this.config.checkIntervalMs);
  }

  /**
   * Stop the monitoring loop
   */
  private stopMonitoring(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
      this.logger.log('Queue monitoring stopped');
    }
  }

  /**
   * Clean up resources
   */
  private async cleanup(): Promise<void> {
    for (const [name, queue] of this.queues) {
      try {
        await queue.close();
        this.logger.debug(`Closed queue: ${name}`);
      } catch (error) {
        this.logger.warn(`Error closing queue ${name}:`, error);
      }
    }
    this.queues.clear();
    for (const name of [...this.queueConnections.keys()]) {
      this.closeQueueConnection(name);
    }

    if (this.redisClient) {
      await this.redisClient.quit();
    }
  }

  /**
   * Run health check on all queues
   */
  private async runHealthCheck(): Promise<void> {
    await this.alertIfQueuesUnreadable();
    if (this.healthCheckInProgress) {
      this.logger.debug('Health check already in progress, skipping this tick');
      return;
    }

    this.healthCheckInProgress = true;
    try {
      this.state.lastCheckTimestamp = new Date();
      const alerts: QueueAlert[] = [];

      await this.syncQueues();

      for (const [name, queue] of this.queues) {
        try {
          const metrics = await this.collectQueueMetrics(name, queue);
          this.updateMetricsHistory(name, metrics);

          const queueAlerts = this.evaluateThresholds(metrics);
          alerts.push(...queueAlerts);
        } catch (error) {
          this.logger.error(
            `Error collecting metrics for queue ${name}:`,
            error,
          );
        }
      }

      // Process alerts
      await this.processAlerts(alerts);
    } finally {
      this.healthCheckInProgress = false;
    }
  }

  /**
   * Redis commands wait for a lost connection instead of failing, so a check
   * hangs through an outage and evaluates nothing. Alert once; the next check
   * that reads a queue resolves it.
   */
  private async alertIfQueuesUnreadable(): Promise<void> {
    const silentMs = Date.now() - this.lastQueueReadAt;
    const limitMs = this.unreadableLimitMs();
    if (silentMs < limitMs || this.state.activeAlerts.has(CHECK_FAILED_KEY)) {
      return;
    }
    const alert = this.createAlert(
      'all queues',
      'QUEUE_CHECK_FAILED',
      'critical',
      `No queue could be read for ${(silentMs / MINUTE_MS).toFixed(1)} minutes. Redis may be down; checks and runs do not start without it.`,
      silentMs,
      limitMs,
      new Date(),
    );
    if (this.inCooldown(alert)) return;
    this.state.activeAlerts.set(CHECK_FAILED_KEY, alert);
    await this.sendAlertNotification(alert);
  }

  private unreadableLimitMs(): number {
    return Math.max(CHECK_FAILED_AFTER_MS, 3 * this.config.checkIntervalMs);
  }

  private markQueueRead(): void {
    const now = Date.now();
    if (
      !this.queuesReadableSince ||
      now - this.lastQueueReadAt >= this.unreadableLimitMs()
    ) {
      this.queuesReadableSince = now;
    }
    this.lastQueueReadAt = now;
  }

  /**
   * Since when the most overdue scheduled job is late, or null when none is.
   * Only a running consumer moves due jobs on, so when it is gone they stay here
   * and the queue looks idle. After a restart or a Redis outage every schedule is
   * late, so the count starts when queues became readable again.
   */
  private async oldestOverdueAt(queue: Queue): Promise<number | null> {
    const [, score] = await this.redisClient.zrange(
      queue.toKey('delayed'),
      0,
      0,
      'WITHSCORES',
    );
    this.markQueueRead();
    const dueAt = Math.floor(Number(score) / DELAYED_SCORE_FACTOR);
    return score && dueAt < Date.now()
      ? Math.max(dueAt, this.queuesReadableSince)
      : null;
  }

  /**
   * Collect metrics for a queue
   */
  private async collectQueueMetrics(
    name: string,
    queue: Queue,
  ): Promise<QueueMetrics> {
    const [counts, isPaused, oldestActive, newestActive] = await Promise.all([
      queue.getJobCounts(),
      queue.isPaused(),
      // BullMQ pushes jobs onto the head of the active list, so the tail holds
      // the oldest runs and the head holds jobs just rerun after a stall.
      queue.getJobs(['active'], 0, ACTIVE_JOB_SAMPLE - 1, true),
      queue.getJobs(['active'], 0, ACTIVE_JOB_SAMPLE - 1),
    ]);
    // A job can finish between the range read and the hash read.
    const sampledActive = [
      ...new Map(
        [...oldestActive, ...newestActive]
          .filter((job) => job?.processedOn)
          .map((job) => [job.id, job]),
      ).values(),
    ];
    const oldestActiveStartedAt = sampledActive.length
      ? Math.min(...sampledActive.map((job) => job.processedOn as number))
      : null;
    // A job seen for the first time with a counter above 0 counts only if it
    // was rerun while this process watched the queue (from one interval before
    // the first check). Older reruns (e.g. before a worker restart) are
    // recorded silently. Not tied to the last interval: a job rerun outside the
    // sample, or across a skipped check, must still alert when first seen.
    const checkedAt = Date.now();
    const seen = new Map(this.seenStalledCounters.get(name));
    const rerunCutoff =
      this.watchingSince.get(name) ?? checkedAt - this.config.checkIntervalMs;
    const stalledActiveJobs = sampledActive.filter((job) => {
      const counter = job.stalledCounter ?? 0;
      const last = seen.get(String(job.id))?.counter;
      return last === undefined
        ? counter > 0 && (job.processedOn as number) >= rerunCutoff
        : counter > last;
    }).length;
    for (const job of sampledActive) {
      seen.set(String(job.id), {
        counter: job.stalledCounter ?? 0,
        seenAt: checkedAt,
      });
    }
    // A job can drop out of the sample while still active, so keep its
    // baseline until it has been unseen for longer than the queue's stall limit.
    const keepAfter =
      checkedAt - stallLimitMs(name) - this.config.checkIntervalMs;
    for (const [id, entry] of seen) {
      if (entry.seenAt < keepAfter) seen.delete(id);
    }

    // Oldest waiting job: the range applies per list, so this reads the tail
    // of the wait list and the first prioritized job (trial runs).
    // shortcut: within one priority the zset is FIFO; with mixed priorities it
    // returns the highest priority's oldest job. Scan more if that matters.
    const waitingJobs = (
      await queue.getJobs(['waiting', 'prioritized'], 0, 0, true)
    ).filter((job) => job?.timestamp);
    const overdueAt = await this.oldestOverdueAt(queue);
    const waitingSince = waitingJobs.map((job) => job.timestamp);
    if (overdueAt !== null) waitingSince.push(overdueAt);
    const oldestJobTimestamp = waitingSince.length
      ? Math.min(...waitingSince)
      : null;

    // Processing-time trend from local samples
    const history = this.state.metricsHistory.get(name) || [];
    const recentHistory = history.filter(
      (m) =>
        new Date().getTime() - m.timestamp.getTime() <
        this.config.failureRateWindowMs,
    );

    // getJobCounts() only counts jobs still stored, and queues that remove jobs
    // on completion or cap failures make it useless as throughput. BullMQ's
    // per-minute metrics count every finished job, removed or not.
    const now = Date.now();
    const windowMinutes = Math.min(
      METRICS_MAX_MINUTES,
      Math.max(1, Math.ceil(this.config.failureRateWindowMs / MINUTE_MS)),
    );
    const [completedMetrics, failedMetrics] = await Promise.all([
      queue.getMetrics('completed', 0, windowMinutes - 1),
      queue.getMetrics('failed', 0, windowMinutes - 1),
    ]);

    // Metrics live in Redis, so no local warm-up is needed after a restart;
    // the minimum finished-job count keeps low volume from reading as high.
    let failureRate = 0;
    const newCompleted = finishedInWindow(completedMetrics, windowMinutes, now);
    const newFailed = finishedInWindow(failedMetrics, windowMinutes, now);
    const totalProcessed = newCompleted + newFailed;
    if (totalProcessed >= MIN_FINISHED_FOR_FAILURE_RATE) {
      failureRate = (newFailed / totalProcessed) * 100;
    }

    // Calculate average processing time (simplified - based on completed count trend)
    let averageProcessingTime: number | null = null;
    if (recentHistory.length >= 2) {
      const firstSample = recentHistory[0];
      const lastSample = recentHistory[recentHistory.length - 1];
      const completedDiff = lastSample.completed - firstSample.completed;
      const timeDiff =
        lastSample.timestamp.getTime() - firstSample.timestamp.getTime();
      if (completedDiff > 0 && timeDiff > 0) {
        averageProcessingTime = timeDiff / completedDiff;
      }
    }

    // Commit the baselines only once every read above succeeded; a failed
    // check must not hide a stall from the next one.
    this.seenStalledCounters.set(name, seen);
    if (!this.watchingSince.has(name))
      this.watchingSince.set(name, rerunCutoff);

    return {
      name,
      // Jobs with a priority wait in their own set.
      waiting: (counts.waiting || 0) + (counts.prioritized || 0),
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
      paused: isPaused ? 1 : 0,
      waitingChildren: counts['waiting-children'] || 0,
      oldestJobTimestamp,
      oldestJobOverdue: overdueAt !== null && overdueAt === oldestJobTimestamp,
      averageProcessingTime,
      failureRate,
      oldestActiveStartedAt,
      stalledActiveJobs,
      timestamp: new Date(),
    };
  }

  /**
   * Update metrics history for a queue
   */
  private updateMetricsHistory(name: string, metrics: QueueMetrics): void {
    const history = this.state.metricsHistory.get(name) || [];
    history.push(metrics);

    // Keep only the last N samples
    while (history.length > this.metricsHistoryLimit) {
      history.shift();
    }

    this.state.metricsHistory.set(name, history);
  }

  /**
   * Evaluate thresholds and generate alerts
   */
  private evaluateThresholds(metrics: QueueMetrics): QueueAlert[] {
    const alerts: QueueAlert[] = [];
    const now = new Date();

    // Check queue depth
    const queueDepth = metrics.waiting + metrics.delayed;
    const queueDepthPercent = (queueDepth / this.config.maxQueueDepth) * 100;

    if (queueDepthPercent >= this.config.queueDepthCriticalThreshold) {
      alerts.push(
        this.createAlert(
          metrics.name,
          'QUEUE_DEPTH_HIGH',
          'critical',
          `Queue depth at ${queueDepthPercent.toFixed(1)}% (${queueDepth} jobs)`,
          queueDepthPercent,
          this.config.queueDepthCriticalThreshold,
          now,
        ),
      );
    } else if (queueDepthPercent >= this.config.queueDepthWarningThreshold) {
      alerts.push(
        this.createAlert(
          metrics.name,
          'QUEUE_DEPTH_HIGH',
          'warning',
          `Queue depth at ${queueDepthPercent.toFixed(1)}% (${queueDepth} jobs)`,
          queueDepthPercent,
          this.config.queueDepthWarningThreshold,
          now,
        ),
      );
    }

    // Check wait time
    if (metrics.oldestJobTimestamp) {
      const waitTimeMs = now.getTime() - metrics.oldestJobTimestamp;
      const waited = `${(waitTimeMs / 60000).toFixed(1)} minutes`;
      const message = metrics.oldestJobOverdue
        ? `A scheduled job is overdue by ${waited}`
        : `Oldest job waiting for ${waited}`;

      if (waitTimeMs >= this.config.waitTimeCriticalThresholdMs) {
        alerts.push(
          this.createAlert(
            metrics.name,
            'WAIT_TIME_HIGH',
            'critical',
            message,
            waitTimeMs,
            this.config.waitTimeCriticalThresholdMs,
            now,
          ),
        );
      } else if (waitTimeMs >= this.config.waitTimeWarningThresholdMs) {
        alerts.push(
          this.createAlert(
            metrics.name,
            'WAIT_TIME_HIGH',
            'warning',
            message,
            waitTimeMs,
            this.config.waitTimeWarningThresholdMs,
            now,
          ),
        );
      }
    }

    // Check failure rate
    if (metrics.failureRate >= this.config.failureRateCriticalThreshold) {
      alerts.push(
        this.createAlert(
          metrics.name,
          'FAILURE_RATE_HIGH',
          'critical',
          `Failure rate at ${metrics.failureRate.toFixed(1)}%`,
          metrics.failureRate,
          this.config.failureRateCriticalThreshold,
          now,
        ),
      );
    } else if (metrics.failureRate >= this.config.failureRateWarningThreshold) {
      alerts.push(
        this.createAlert(
          metrics.name,
          'FAILURE_RATE_HIGH',
          'warning',
          `Failure rate at ${metrics.failureRate.toFixed(1)}%`,
          metrics.failureRate,
          this.config.failureRateWarningThreshold,
          now,
        ),
      );
    }

    // Check processing time
    if (metrics.averageProcessingTime !== null) {
      if (
        metrics.averageProcessingTime >=
        this.config.processingTimeCriticalThresholdMs
      ) {
        alerts.push(
          this.createAlert(
            metrics.name,
            'PROCESSING_TIME_HIGH',
            'critical',
            `Average processing time ${(metrics.averageProcessingTime / 60000).toFixed(1)} minutes`,
            metrics.averageProcessingTime,
            this.config.processingTimeCriticalThresholdMs,
            now,
          ),
        );
      } else if (
        metrics.averageProcessingTime >=
        this.config.processingTimeWarningThresholdMs
      ) {
        alerts.push(
          this.createAlert(
            metrics.name,
            'PROCESSING_TIME_HIGH',
            'warning',
            `Average processing time ${(metrics.averageProcessingTime / 60000).toFixed(1)} minutes`,
            metrics.averageProcessingTime,
            this.config.processingTimeWarningThresholdMs,
            now,
          ),
        );
      }
    }

    // Check for stalled queue: a job active past its queue's timeout, or a job
    // running again after BullMQ caught it stalling (its worker lost the lock).
    const limitMs = stallLimitMs(metrics.name);
    const activeForMs =
      metrics.oldestActiveStartedAt != null
        ? now.getTime() - metrics.oldestActiveStartedAt
        : 0;
    if (metrics.stalledActiveJobs > 0) {
      alerts.push(
        this.createAlert(
          metrics.name,
          'QUEUE_STALLED',
          'critical',
          `Queue stalled: ${metrics.stalledActiveJobs} active job(s) rerun after BullMQ reported them stalled`,
          metrics.stalledActiveJobs,
          0,
          now,
        ),
      );
    } else if (activeForMs > limitMs) {
      alerts.push(
        this.createAlert(
          metrics.name,
          'QUEUE_STALLED',
          'critical',
          `Queue appears stalled: oldest active job running for ${(activeForMs / MINUTE_MS).toFixed(1)} minutes (limit ${(limitMs / MINUTE_MS).toFixed(0)})`,
          activeForMs,
          limitMs,
          now,
        ),
      );
    }

    return alerts;
  }

  /**
   * Create an alert object
   */
  private createAlert(
    queueName: string,
    alertType: QueueAlertType,
    severity: AlertSeverity,
    message: string,
    currentValue: number,
    threshold: number,
    timestamp: Date,
  ): QueueAlert {
    return {
      id: uuidv4(),
      queueName,
      alertType,
      severity,
      message,
      currentValue,
      threshold,
      timestamp,
      resolved: false,
    };
  }

  /**
   * Process alerts - send notifications for new alerts, resolve old ones
   */
  private async processAlerts(newAlerts: QueueAlert[]): Promise<void> {
    const now = new Date();

    // Check for resolved alerts
    const currentAlertKeys = new Set(
      newAlerts.map((a) => `${a.queueName}:${a.alertType}`),
    );
    for (const [key, activeAlert] of this.state.activeAlerts) {
      // A check can complete although every queue read failed.
      const stillUnreadable =
        key === CHECK_FAILED_KEY &&
        this.lastQueueReadAt < activeAlert.timestamp.getTime();
      if (!currentAlertKeys.has(key) && !stillUnreadable) {
        // Alert resolved
        activeAlert.resolved = true;
        activeAlert.resolvedAt = now;
        this.state.alertHistory.push(activeAlert);
        this.state.activeAlerts.delete(key);
        this.logger.log(
          `Alert resolved: ${activeAlert.queueName} - ${activeAlert.alertType}`,
        );
      }
    }

    // Process new alerts
    for (const alert of newAlerts) {
      const alertKey = `${alert.queueName}:${alert.alertType}`;
      const existingAlert = this.state.activeAlerts.get(alertKey);

      if (existingAlert) {
        // Update existing alert if severity changed
        if (existingAlert.severity !== alert.severity) {
          this.state.activeAlerts.set(alertKey, alert);
          await this.sendAlertNotification(alert);
        }
      } else {
        if (!this.inCooldown(alert)) {
          this.state.activeAlerts.set(alertKey, alert);
          await this.sendAlertNotification(alert);
        }
      }
    }

    // Trim alert history (keep last 1000)
    while (this.state.alertHistory.length > 1000) {
      this.state.alertHistory.shift();
    }
  }

  /** The last alert of this kind, now resolved, was sent less than a cooldown ago. */
  private inCooldown(alert: QueueAlert): boolean {
    return this.state.alertHistory.some(
      (past) =>
        past.queueName === alert.queueName &&
        past.alertType === alert.alertType &&
        Date.now() - past.timestamp.getTime() < this.config.alertCooldownMs,
    );
  }

  /**
   * Send alert notification via configured channels
   */
  private async sendAlertNotification(alert: QueueAlert): Promise<void> {
    this.logger.warn(`Queue alert: ${alert.queueName} - ${alert.message}`);

    // Send to Slack if configured
    if (this.config.slackWebhookUrl) {
      try {
        await executeWithRetry(() => this.sendSlackNotification(alert), {
          maxRetries: 3,
          initialDelayMs: 1000,
          maxDelayMs: 10000,
        });
      } catch (error) {
        this.logger.error('Failed to send Slack alert:', error);
      }
    }

    // Send to custom webhook if configured
    if (this.config.alertWebhookUrl) {
      try {
        await executeWithRetry(() => this.sendWebhookNotification(alert), {
          maxRetries: 3,
          initialDelayMs: 1000,
          maxDelayMs: 10000,
        });
      } catch (error) {
        this.logger.error('Failed to send webhook alert:', error);
      }
    }
  }

  /**
   * Send Slack notification
   */
  private async sendSlackNotification(alert: QueueAlert): Promise<void> {
    if (!this.config.slackWebhookUrl) return;

    const color = alert.severity === 'critical' ? '#dc3545' : '#ffc107';

    const response = await fetch(this.config.slackWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attachments: [
          {
            color,
            title: `Queue Alert: ${alert.queueName}`,
            fields: [
              { title: 'Type', value: alert.alertType, short: true },
              {
                title: 'Severity',
                value: alert.severity.toUpperCase(),
                short: true,
              },
              { title: 'Message', value: alert.message, short: false },
              {
                title: 'Current Value',
                value: alert.currentValue.toFixed(2),
                short: true,
              },
              {
                title: 'Threshold',
                value: String(alert.threshold),
                short: true,
              },
            ],
            footer: 'Queue Alerting Service',
            ts: Math.floor(alert.timestamp.getTime() / 1000),
          },
        ],
      }),
    });

    if (!response.ok) {
      throw new Error(`Slack webhook failed: ${response.status}`);
    }
  }

  /**
   * Send webhook notification
   */
  private async sendWebhookNotification(alert: QueueAlert): Promise<void> {
    if (!this.config.alertWebhookUrl) return;

    const response = await fetch(this.config.alertWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'queue_alert',
        alert,
      }),
    });

    if (!response.ok) {
      throw new Error(`Webhook failed: ${response.status}`);
    }
  }

  /**
   * Get current queue metrics (for health endpoint)
   */
  getMetrics(): Map<string, QueueMetrics[]> {
    return this.state.metricsHistory;
  }

  /**
   * Get active alerts
   */
  getActiveAlerts(): QueueAlert[] {
    return Array.from(this.state.activeAlerts.values());
  }

  /**
   * Get alert history
   */
  getAlertHistory(limit = 100): QueueAlert[] {
    return this.state.alertHistory.slice(-limit);
  }

  /**
   * Get current configuration
   */
  getConfig(): QueueAlertingConfig {
    return { ...this.config };
  }
}

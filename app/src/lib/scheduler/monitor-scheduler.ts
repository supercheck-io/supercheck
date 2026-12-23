/**
 * Monitor Scheduler Processor
 *
 * Handles scheduled monitor triggers. Monitors don't use the capacity
 * manager (they're lightweight checks), so this directly enqueues to
 * regional monitor queues.
 */

import { Job } from 'bullmq';
import { isOrgPendingDeletion } from '@/lib/deletion/org-state';
import { eq } from 'drizzle-orm';
import { db } from '@/utils/db';
import { monitors } from '@/db/schema';
import {
  getQueues,
  monitorQueueName,
  enqueueMonitorLocationJobs,
  queueLogger,
} from '@/lib/queue';
import type { LocationConfig, MonitorConfig, MonitoringLocation } from '@/db/schema';
import {
  partitionMonitorLocationsByAvailability,
  resolveMonitorLocations,
} from '@/lib/monitor-location-routing';

import { recordSchedulingFailure } from '@/lib/monitor-scheduling-failure';
import { schedulerCoversTick } from './scheduler-entries';
import { NoLiveWorkersError } from '@/lib/no-live-workers-error';
import {
  abortMonitorCycle,
  MonitorCycleClosedError,
  missingCycleClosureEnabled,
  monitorCycleId,
  monitorCyclePolicy,
} from '@/lib/monitor-cycles';

const logger = queueLogger;

/**
 * Monitor job data structure
 */
export interface MonitorJobData {
  monitorId: string;
  projectId?: string;
  type: 'http_request' | 'website' | 'ping_host' | 'port_check' | 'synthetic_test' | 'mcp_server';
  target: string;
  config?: MonitorConfig;
  frequencyMinutes?: number;
  executionLocation?: MonitoringLocation;
  executionGroupId?: string;
  expectedLocations?: MonitoringLocation[];
  retryLimit?: number;
  jobData?: MonitorJobData;
}

// Job retention settings
const COMPLETED_JOB_RETENTION = { count: 500, age: 24 * 3600 };
const FAILED_JOB_RETENTION = { count: 1000, age: 7 * 24 * 3600 };

/**
 * Process a scheduled monitor trigger
 */
export async function processScheduledMonitor(
  job: Job<MonitorJobData>
): Promise<{ success: boolean }> {
  const monitorId = job.data.monitorId;

  const data = job.data;
  // Handle nested jobData structure from some trigger paths
  let executionJobData = data.jobData ?? data;
  const retryLimit = data.retryLimit || 3;

  const finalAttempt = (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
  // Read outside the try: a database failure here says nothing about the monitored service, so it
  // must surface to BullMQ for a retry and not be recorded as the monitor being down.
  const monitor = await db.query.monitors.findFirst({
    where: eq(monitors.id, monitorId),
    columns: { config: true, target: true, type: true, projectId: true, organizationId: true, frequencyMinutes: true, enabled: true, status: true, deletingAt: true },
  });
  // A tick of a legacy repeatable (the release before job schedulers) has an md5 repeat key, not the scheduler id.
  const legacyTick = !!job.repeatJobKey && job.repeatJobKey !== `scheduled-monitor-${monitorId}`;
  if (!monitor || monitor.enabled === false || monitor.status === 'paused' || monitor.deletingAt || monitor.type === 'heartbeat') {
    // A deleted monitor still firing means the schedule delete after commit failed, so remove this job's
    // own schedule. Best effort: a later firing retries. A paused monitor's scheduler is left alone: resume
    // upserts the same id, so removing here could race a resume and unschedule a live monitor. A legacy
    // repeatable is never re-created by resume, so it always goes.
    // A heartbeat is never scheduled (the worker sweep evaluates its pings), so a stray schedule goes too.
    if ((!monitor || monitor.deletingAt || monitor.type === 'heartbeat' || legacyTick) && job.repeatJobKey) {
      try {
        const { monitorSchedulerQueue } = await getQueues();
        await monitorSchedulerQueue.removeJobScheduler(job.repeatJobKey); // handles scheduler ids and legacy keys
      } catch (error) {
        logger.warn({ err: error, monitorId }, 'Unable to remove stale monitor schedule');
      }
    }
    return { success: false };
  }
  // Mid-rollout a replica of the previous release can add a legacy repeatable next to the scheduler. Both would fire,
  // and their ticks have different ids, so the legacy one removes itself once the scheduler exists, and skips its
  // check when the scheduler covers its slot.
  if (legacyTick) {
    try {
      const { monitorSchedulerQueue } = await getQueues();
      const scheduler = await monitorSchedulerQueue.getJobScheduler(`scheduled-monitor-${monitorId}`);
      if (scheduler) {
        // Decided before the best-effort removal, and only on the first attempt: a retry's cycle was admitted already.
        const duplicate = job.attemptsMade === 0 && schedulerCoversTick(scheduler, job);
        await monitorSchedulerQueue.removeJobScheduler(job.repeatJobKey!).catch((error: unknown) => {
          logger.warn({ err: error, monitorId }, 'Unable to remove a legacy monitor repeatable');
        });
        if (duplicate) return { success: false };
      }
    } catch (error) {
      logger.warn({ err: error, monitorId }, 'Unable to check for a duplicate legacy monitor schedule');
    }
  }
  // Pending organization deletion: read-only means no new checks (fresh read, it admits work). The schedule itself is left to
  // quiescing so a tick that raced a cancellation cannot strip the schedule the cancellation restored.
  if (await isOrgPendingDeletion(monitor.organizationId, { fresh: true })) return { success: false };
  try {
    executionJobData = {
      ...executionJobData,
      target: monitor.target,
      type: monitor.type,
      projectId: monitor.projectId ?? undefined,
      frequencyMinutes: monitor.frequencyMinutes,
      config: monitor.config ?? undefined,
    };
    await enqueueMonitorExecutionJobs(executionJobData, retryLimit, {
      // Retries of one scheduled cycle share the scheduler job id, hence one durable cycle.
      key: job.id,
      finalAttempt,
    });
  } catch (error) {
    if (error instanceof MonitorCycleClosedError) {
      // The cycle already closed (deadline passed while publication kept failing). Publishing now
      // would discard every result, and the cycle was either judged from the results it has or never started, which is not downtime.
      logger.warn(
        { monitorId: executionJobData.monitorId, cycleId: error.cycleId },
        'Skipping publication into an already closed monitor cycle',
      );
      return { success: false };
    }
    // Failures before publication (no live workers, routing, queue lookup) can leave a cycle from an
    // earlier attempt open with no jobs; with no retry left it must not close as missing-region downtime.
    if (finalAttempt && job.id && missingCycleClosureEnabled()) {
      await abortMonitorCycle(
        monitorCycleId(executionJobData.monitorId, job.id),
      ).catch((abortError) =>
        logger.warn({ err: abortError }, 'Unable to abort monitor cycle'),
      );
    }
    if (error instanceof NoLiveWorkersError) {
      // Worker absence is not monitor downtime; skip the cycle, but rethrow so BullMQ retries
      // while workers may come back. Sustained absence is for worker-health alerting.
      logger.warn(
        { monitorId: error.monitorId, expectedLocations: error.expectedLocations },
        'Skipping monitor cycle: no live workers in any expected location',
      );
      throw error;
    }
    // Record every other enqueue failure so the monitor cannot remain falsely up, but only once the retries are used up:
    // a short Redis failure that the next attempt survives is not downtime, and one missed check is one failure.
    if (finalAttempt) {
      await recordSchedulingFailure(executionJobData.monitorId, error instanceof Error ? error.message : String(error));
    }
    throw error; // Re-throw so BullMQ marks the scheduler job as failed
  }

  return { success: true };
}

/** Waiting jobs, with nothing active, above which a regional queue is treated as not consumed (normal scheduled load is spread across the interval). */
export const MAX_WAITING_MONITOR_JOBS = 1000;

async function findBackloggedLocations(
  locations: string[],
  queues: Record<string, { getWaitingCount(): Promise<number>; getActiveCount(): Promise<number> }>
): Promise<string[]> {
  const stuck = await Promise.all(
    // Fail open: an unreadable count must not stop checks.
    locations.map(async (location) => {
      try {
        const queue = queues[location];
        // Busy is not stuck: a deep queue that is still being worked on keeps its checks.
        return (await queue.getWaitingCount()) > MAX_WAITING_MONITOR_JOBS && (await queue.getActiveCount()) === 0;
      } catch {
        return false;
      }
    })
  );
  return locations.filter((_, i) => stuck[i]);
}

/**
 * Enqueue monitor execution jobs to regional queues
 */
async function enqueueMonitorExecutionJobs(
  jobData: MonitorJobData,
  retryLimit: number,
  cycle: { key?: string; finalAttempt: boolean }
): Promise<void> {
  const monitorConfig = jobData.config;
  const locationConfig = monitorConfig?.locationConfig as LocationConfig | null ?? null;

  // Get effective locations (multi-location monitoring) - now async
  const effectiveLocations = await resolveMonitorLocations(locationConfig, jobData.projectId, {
    monitorType: jobData.type,
  });
  const expectedLocations = Array.from(new Set(effectiveLocations));

  // Get queue instances
  const queues = await getQueues();

  // First pass: determine which locations have active queues
  const partitioned = await partitionMonitorLocationsByAvailability(
    expectedLocations,
    Object.keys(queues.monitorExecutionQueue),
    monitorQueueName
  );
  // A region with a heartbeat but a queue nobody consumes is skipped like an offline one, not fed more jobs.
  const backlogged = await findBackloggedLocations(partitioned.enqueuedLocations, queues.monitorExecutionQueue);
  const enqueuedLocations = partitioned.enqueuedLocations.filter((location) => !backlogged.includes(location));
  const skippedLocations = [...partitioned.skippedLocations, ...backlogged];

  if (enqueuedLocations.length === 0 && expectedLocations.length > 0) {
    throw new NoLiveWorkersError(jobData.monitorId, expectedLocations);
  }

  if (skippedLocations.length > 0) {
    logger.warn(
      {
        monitorId: jobData.monitorId,
        skippedLocations,
        enqueuedLocations,
      },
      `Monitor ${jobData.monitorId}: ${skippedLocations.length} location(s) skipped ` +
      `due to missing/offline workers or an unconsumed queue. Aggregation will proceed with ${enqueuedLocations.length} location(s).`
    );
  }

  await enqueueMonitorLocationJobs(
    queues.monitorExecutionQueue, { ...jobData, scheduledCheck: true }, enqueuedLocations,
    {
      attempts: retryLimit,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: COMPLETED_JOB_RETENTION,
      removeOnFail: FAILED_JOB_RETENTION,
      // No BullMQ priority: prioritized jobs live in the `:prioritized` sorted set,
      // which KEDA's redis list triggers cannot see. Scheduled checks queue FIFO in
      // `:wait`; immediate runs use lifo to go ahead of them (see queue.ts).
    },
    {
      key: cycle.key,
      // Regions with no live worker are skipped, not failed: only enqueued regions can be "missing".
      configuredLocations: enqueuedLocations,
      policy: monitorCyclePolicy(locationConfig),
      abortOnFailure: cycle.finalAttempt,
    }
  );
}

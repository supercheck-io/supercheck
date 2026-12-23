import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { Queue } from "bullmq";
import { and, eq, isNull, or } from "drizzle-orm";
import { z } from "zod";

import { alertHistory, jobs, monitors } from "@/db/schema";
import { isAttemptedAlertStatus } from "@/lib/alert-escalation";
import { getRedisConnection, queueLogger } from "@/lib/queue";
import { isSreBackgroundAlertTriageEnabled } from "@/sre/lib/feature-gates";
import { db } from "@/utils/db";

export const SRE_ALERT_TRIAGE_QUEUE_NAME = "sre-alert-triage";
const ENQUEUE_TIMEOUT_MS = 5_000;

const enqueueSchema = z.object({
  alertHistoryId: z.string().guid(),
});

/** A monitor failure with no alert row behind it; same shape as the worker's source-failure job. */
export type SreSourceFailure = {
  sourceType: "monitor";
  sourceId: string;
  type: "monitor_failure";
  message: string;
  firedAt: string;
};

/** A monitor that came back up; same shape as the worker's source-recovery job. */
export type SreSourceRecovery = { sourceType: "monitor"; sourceId: string; recoveredAt: string };

export type SreAlertTriageQueueJob =
  | z.infer<typeof enqueueSchema>
  | { sourceFailure: SreSourceFailure }
  | { sourceRecovery: SreSourceRecovery };

let queue: Queue<SreAlertTriageQueueJob> | null = null;

type SreAlertTriageEnqueueSkipReason =
  | "alert_not_found"
  | "non_sent_alert"
  | "unsupported_source";

type SreAlertTriageEnqueuePrecheck =
  | { shouldEnqueue: true }
  | { shouldEnqueue: false; reason: SreAlertTriageEnqueueSkipReason };

// Mirrors the worker enqueue rule: delivered or failed alerts, firing or recovery,
// from a monitor or job. Incident dedup, recovery and reopen happen in the processor.
async function shouldEnqueueAlertTriage(alertHistoryId: string): Promise<SreAlertTriageEnqueuePrecheck> {
  const [alert] = await db
    .select({
      status: alertHistory.status,
      monitorId: alertHistory.monitorId,
      jobId: alertHistory.jobId,
      monitorOrganizationId: monitors.organizationId,
      jobOrganizationId: jobs.organizationId,
    })
    .from(alertHistory)
    .leftJoin(monitors, eq(alertHistory.monitorId, monitors.id))
    .leftJoin(jobs, eq(alertHistory.jobId, jobs.id))
    .where(and(eq(alertHistory.id, alertHistoryId), or(isNull(alertHistory.monitorId), liveMonitor()), or(isNull(alertHistory.jobId), liveJob())))
    .limit(1);

  if (!alert) {
    return { shouldEnqueue: false, reason: "alert_not_found" };
  }

  if (!isAttemptedAlertStatus(alert.status)) {
    return { shouldEnqueue: false, reason: "non_sent_alert" };
  }

  if (!(alert.monitorId ?? alert.jobId) || !(alert.monitorOrganizationId ?? alert.jobOrganizationId)) {
    return { shouldEnqueue: false, reason: "unsupported_source" };
  }

  return { shouldEnqueue: true };
}

export async function getSreAlertTriageQueue() {
  if (queue) {
    return queue;
  }

  const connection = await getRedisConnection();
  queue = new Queue<SreAlertTriageQueueJob>(SRE_ALERT_TRIAGE_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 2,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: { age: 7 * 24 * 60 * 60, count: 1000 },
      removeOnFail: { age: 14 * 24 * 60 * 60, count: 1000 },
    },
  });

  queue.on("error", (error) => queueLogger.error({ err: error }, "SRE alert triage queue error"));
  return queue;
}

export async function closeSreAlertTriageQueue() {
  const q = queue;
  queue = null;
  await q?.close();
}

export async function enqueueSreAlertTriageJob(input: SreAlertTriageQueueJob) {
  if (!isSreBackgroundAlertTriageEnabled()) {
    return null;
  }

  const parsed = enqueueSchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }

  try {
    const precheck = await shouldEnqueueAlertTriage(parsed.data.alertHistoryId);
    if (!precheck.shouldEnqueue) {
      queueLogger.info(
        {
          event: "sre_alert_triage_enqueue_skipped",
          alertHistoryId: parsed.data.alertHistoryId,
          reason: precheck.reason,
        },
        "SRE alert triage enqueue skipped"
      );
      return null;
    }
  } catch (error) {
    queueLogger.error(
      {
        event: "sre_alert_triage_enqueue_precheck_failed",
        err: error,
        alertHistoryId: parsed.data.alertHistoryId,
      },
      "SRE alert triage enqueue dedup check failed; enqueueing for processor-level DB dedup"
    );
  }

  const triageQueue = await getSreAlertTriageQueue();
  // BullMQ custom job IDs must not contain a colon.
  return addBounded(triageQueue.add("triage-alert-history", parsed.data, { jobId: `sre-alert-triage-${parsed.data.alertHistoryId}` }));
}

/**
 * While Redis is disconnected an add waits in the client's offline queue forever, which would hold the incident
 * sweep's transaction and lock. All adds use fixed job ids, so one that times out and lands later is a no-op.
 */
async function addBounded<T>(add: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      add,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("SRE alert triage enqueue timed out")), ENQUEUE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Queues a monitor failure for incident tracking. The job id is the worker's own, so a check signalled twice is one job.
 * `checkedAt` is the check behind the signal when `firedAt` is an earlier alert: each new check can then retry it.
 */
export async function enqueueSreSourceFailure(failure: SreSourceFailure, checkedAt = new Date(failure.firedAt)) {
  if (!isSreBackgroundAlertTriageEnabled()) return null;
  const triageQueue = await getSreAlertTriageQueue();
  return addBounded(
    triageQueue.add(
      "source-failure",
      { sourceFailure: failure },
      { jobId: `sre-failure-${failure.sourceType}-${failure.sourceId}-${checkedAt.getTime()}` },
    ),
  );
}

/** Queues a monitor recovery so its incidents resolve, or note it. The job id is the worker's own, as above. */
export async function enqueueSreSourceRecovery(recovery: SreSourceRecovery) {
  if (!isSreBackgroundAlertTriageEnabled()) return null;
  const triageQueue = await getSreAlertTriageQueue();
  return addBounded(
    triageQueue.add(
      "source-recovery",
      { sourceRecovery: recovery },
      { jobId: `sre-recovery-${recovery.sourceType}-${recovery.sourceId}-${Date.parse(recovery.recoveredAt)}` },
    ),
  );
}

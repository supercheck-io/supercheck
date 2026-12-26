import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bullmq";

import { watchConsumer } from "@/lib/consumer-watchdog";
import type { IncidentPush, SentTicket } from "@/lib/mobile/push-deliver";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { getRedisConnection, queueLogger } from "@/lib/queue";
import { withRedisDeadline } from "@/lib/security/redis-deadline";

export const MOBILE_PUSH_QUEUE = "mobile-push";
const SWEEP_EVERY_MS = 60_000;
/** Expo asks to wait about 15 minutes before reading receipts, and keeps them for a day. */
const RECEIPTS_AFTER_MS = 15 * 60_000;

let worker: Worker | undefined;
let queue: Queue | undefined;

async function openQueue() {
  if (!queue) {
    queue = new Queue(MOBILE_PUSH_QUEUE, { connection: await getRedisConnection() });
    queue.on("error", (error) => queueLogger.error({ err: error }, "Mobile push queue error"));
  }
  return queue;
}

/**
 * Puts an incident event in line for people's phones. Never throws: phones must not hold up email and chat.
 * `eventId`: a page that is tried again passes the same one, so a phone that already rang for it stays quiet.
 */
export async function enqueueIncidentPush(push: Omit<IncidentPush, "eventId">, eventId: string = randomUUID()): Promise<void> {
  if (!isMobileAppEnabled()) return;
  try {
    const data: IncidentPush = { ...push, eventId };
    const pushQueue = await openQueue();
    await withRedisDeadline(await getRedisConnection(), () => pushQueue.add("incident", data, {
      attempts: 6,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: { age: 24 * 3600, count: 500 },
    }));
  } catch (error) {
    queueLogger.error({ err: error, incidentId: push.incidentId }, "Could not queue a mobile alert");
    // Openings have a durable timeline event. For other events preserve the exact intended phones.
    if (push.event !== "created" && push.event !== "reopened") {
      void import("@/lib/mobile/push-deliver")
        .then(({ deliverIncidentPush }) => deliverIncidentPush({ ...push, eventId }, new Date(), true))
        .catch(err => queueLogger.error({ err, incidentId: push.incidentId }, "Could not save a mobile alert"));
    }
  }
}

/** Asks Apple's and Google's answer later. Losing this check only delays the clean-up of a phone that is gone. */
export async function scheduleReceiptCheck(tickets: SentTicket[]): Promise<void> {
  if (!tickets.length) return;
  try {
    const pushQueue = await openQueue();
    await withRedisDeadline(await getRedisConnection(), () => pushQueue.add("receipts", { tickets }, {
      delay: RECEIPTS_AFTER_MS,
      attempts: 3,
      backoff: { type: "exponential", delay: 60_000 },
      removeOnComplete: true,
      removeOnFail: { age: 24 * 3600, count: 100 },
    }));
  } catch (error) {
    queueLogger.warn({ err: error }, "Could not schedule a mobile push receipt check");
  }
}

export async function initializeMobilePush() {
  if (worker || !isMobileAppEnabled()) return;
  // Loaded by the worker only: whoever queues an alert should not pull in the sign-in and permission code behind these.
  const [{ checkReceipts, deliverIncidentPush }, { sweepMobileAlerts }] = await Promise.all([import("@/lib/mobile/push-deliver"), import("@/lib/mobile/push-sweep")]);
  if (worker) return;
  const redis = await getRedisConnection();
  const pushQueue = await openQueue();
  worker = new Worker(
    MOBILE_PUSH_QUEUE,
    async (job) => {
      if (job.name === "receipts") await checkReceipts((job.data as { tickets: SentTicket[] }).tickets);
      else if (job.name === "sweep") await scheduleReceiptCheck(await sweepMobileAlerts());
      else await deliverIncidentPush(job.data as IncidentPush);
    },
    { connection: redis.duplicate(), concurrency: 4, lockDuration: 120_000, metrics: { maxDataPoints: 60 } },
  );
  watchConsumer(worker);
  worker.on("error", (error) => queueLogger.error({ err: error }, "Mobile push worker error"));
  await pushQueue.upsertJobScheduler("mobile-sweep", { every: SWEEP_EVERY_MS }, { name: "sweep", data: {}, opts: { removeOnComplete: true, removeOnFail: 100 } });
}

export function getMobilePushQueue() {
  return queue;
}

export async function shutdownMobilePush() {
  const closing = [worker?.close(), queue?.close()];
  worker = undefined;
  queue = undefined;
  await Promise.allSettled(closing);
}

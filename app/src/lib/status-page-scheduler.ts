import { and, eq, isNull, lte, or } from "drizzle-orm";
import { checkFeatureAvailability } from "@/lib/middleware/plan-enforcement";
import { ensureCustomHostname, isCloudflareSaasEnabled, sweepOrphanCustomHostnames } from "@/lib/cloudflare-custom-hostnames";
import { db } from "@/utils/db";
import { statusPages } from "@/db/schema";
import { checkStatusPageDomain } from "./status-page-domain-check";
import { Queue, Worker } from "bullmq";
import { getRedisConnection } from "./queue";
import { reconcileStatusPages } from "./status-page-reconciliation";
import {
  enqueuePendingDeliveries,
  processDelivery,
} from "./incident-notifications/delivery-worker";
import { checkedTick } from "@/lib/sentry-lazy";
import { watchConsumer } from "@/lib/consumer-watchdog";
import { advanceMaintenanceWindows } from "@/lib/maintenance/windows";
import { publishMaintenanceOccurrences, sendMaintenanceReminders } from "@/lib/maintenance/status-page-posts";

let worker: Worker | undefined;
let queue: Queue | undefined;
// Cloud: once a day per replica, delete Cloudflare custom hostnames no page holds (missed or failed cleanups).
const HOSTNAME_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
let lastHostnameSweepAt = 0;
// Concurrency is 5 (deliveries), so a slow 10 s tick must not overlap the next one in this process.
let tickRunning = false;

export async function initializeStatusPageScheduler() {
  if (worker) return;
  const redis = await getRedisConnection();
  queue = new Queue("status-page-jobs", { connection: redis });
  queue.on("error", (error) => console.error("Status page queue error:", error.message));
  worker = new Worker(
    "status-page-jobs",
    async (job) => {
      if (job.name === "tick") {
        if (tickRunning) return;
        tickRunning = true;
        try {
        // Ticks every 10 s; the check-in is throttled to about one a minute.
        await checkedTick("status-page-reconcile", { type: "interval", value: 1, unit: "minute" }, reconcileStatusPages, (ran) => ran, 50_000);
        // Maintenance windows move to their next occurrence here (idempotent across replicas). A failure must not stop
        // status-page work; the worker never mutes past a window's end, so a missed tick fails open.
        await checkedTick("maintenance-window-advance", { type: "interval", value: 1, unit: "minute" }, () => advanceMaintenanceWindows(), () => true, 50_000)
          .catch((error: unknown) => console.error("Maintenance window advance failed:", error));
        // Series occurrences are posted, then reminders queued, before deliveries expand: a reminder goes out on this
        // tick. Each is idempotent and own-guarded, so a failure never stops status-page work.
        await publishMaintenanceOccurrences().catch((error: unknown) => console.error("Maintenance occurrence publish failed:", error));
        await sendMaintenanceReminders().catch((error: unknown) => console.error("Maintenance reminders failed:", error));
        await enqueuePendingDeliveries(queue!);
        const due = await db
          .select({
            id: statusPages.id,
            organizationId: statusPages.organizationId,
            domain: statusPages.customDomain,
          })
          .from(statusPages)
          .where(
            and(
              eq(statusPages.customDomainVerified, true),
              or(
                isNull(statusPages.customDomainLastCheckedAt),
                lte(
                  statusPages.customDomainLastCheckedAt,
                  new Date(Date.now() - 86400000),
                ),
              ),
            ),
          )
          .limit(5);
        for (const page of due) {
          if (!page.domain) continue;
          // Observability only: a DNS miss never unverifies or detaches a
          // published custom domain. The operator fixes the records.
          const result = await checkStatusPageDomain(page.domain, page.id);
          if (result !== "valid") console.warn("Status page custom domain DNS check failed", { statusPageId: page.id, result });
          const stillHeld = await db
            .update(statusPages)
            .set({ customDomainLastCheckedAt: new Date() })
            .where(
              and(
                eq(statusPages.id, page.id),
                eq(statusPages.customDomain, page.domain),
                eq(statusPages.customDomainVerified, true),
              ),
            )
            .returning({ id: statusPages.id });
          // Cloud: re-register a hostname missing from Cloudflare (self-heal), only while this page still
          // holds the verified domain, its DNS points at us and the org still has custom domains.
          if (stillHeld.length && result === "valid" && isCloudflareSaasEnabled() && (await checkFeatureAvailability(page.organizationId, "customDomains")).available) {
            await ensureCustomHostname(page.domain).catch((error: unknown) =>
              console.error("Cloudflare custom hostname recheck failed", { statusPageId: page.id, error: error instanceof Error ? error.message : String(error) }));
          }
        }
        if (isCloudflareSaasEnabled() && Date.now() - lastHostnameSweepAt >= HOSTNAME_SWEEP_INTERVAL_MS) {
          lastHostnameSweepAt = Date.now();
          await sweepOrphanCustomHostnames()
            .then((removed) => { if (removed) console.info("Removed orphaned Cloudflare custom hostnames", { removed }); })
            .catch((error: unknown) =>
              console.error("Cloudflare custom hostname sweep failed", { error: error instanceof Error ? error.message : String(error) }));
        }
        } finally {
          tickRunning = false;
        }
      } else if (job.name === "deliver") {
        await processDelivery(job.data.deliveryId);
      }
    },
    { connection: redis.duplicate(), concurrency: 5, lockDuration: 120000, metrics: { maxDataPoints: 60 } },
  );
  watchConsumer(worker);
  worker.on("error", (error) =>
    console.error("Status page worker error", error),
  );
  worker.on("failed", (job, error) =>
    console.error("Status page job failed", job?.id, error.message),
  );
  await queue.upsertJobScheduler(
    "status-page-reconciliation",
    { every: 10000 },
    {
      name: "tick",
      data: {},
      opts: { removeOnComplete: true, removeOnFail: 100 },
    },
  );
}

export function getStatusPageQueue() {
  return queue;
}

export async function shutdownStatusPageScheduler() {
  const w = worker;
  const q = queue;
  worker = undefined;
  queue = undefined;
  await Promise.allSettled([w?.close(), q?.close()]);
}

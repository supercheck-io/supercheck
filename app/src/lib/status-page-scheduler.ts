import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { checkFeatureAvailability } from "@/lib/middleware/plan-enforcement";
import { ensureCustomHostname, isCloudflareSaasEnabled, sweepOrphanCustomHostnames } from "@/lib/cloudflare-custom-hostnames";
import { db } from "@/utils/db";
import { logAuditEvent } from "@/lib/audit-logger";
import { statusPages } from "@/db/schema";
import { checkStatusPageDomain, MISSING_PROOF_CHECKS_BEFORE_RELEASE, type DomainCheckResult } from "./status-page-domain-check";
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

// Rows come due 24 h after their last check; the slack keeps a day from being skipped.
const DAILY_CHECK_GAP_MS = 23 * 60 * 60 * 1000;

/**
 * Stores one daily DNS check for the page that still holds `domain`. Missing ownership proof counts
 * up; any answer with the proof present resets it, and "unavailable" (the TXT lookup itself failed) changes nothing.
 * Enough consecutive misses clear the verification so the hostname can be claimed again.
 */
export async function recordDomainCheck(
  pageId: string,
  domain: string,
  result: DomainCheckResult,
): Promise<{ held: boolean; released: boolean }> {
  const missing = statusPages.customDomainMissingProofChecks;
  const limit = MISSING_PROOF_CHECKS_BEFORE_RELEASE;
  const unproven = result === "unproven";
  // One statement: the count and the release can never be saved apart.
  const [row] = await db
    .update(statusPages)
    .set({
      customDomainLastCheckedAt: new Date(),
      customDomainMissingProofChecks: unproven
        ? sql`CASE WHEN ${missing} + 1 >= ${limit} THEN 0 ELSE ${missing} + 1 END`
        : result === "unavailable"
          ? missing
          : 0,
      ...(unproven ? { customDomainVerified: sql`${missing} + 1 < ${limit}` } : {}),
    })
    .where(
      and(
        eq(statusPages.id, pageId),
        eq(statusPages.customDomain, domain),
        eq(statusPages.customDomainVerified, true),
        // One count per day even when several replicas pick the same due row.
        or(isNull(statusPages.customDomainLastCheckedAt), lte(statusPages.customDomainLastCheckedAt, new Date(Date.now() - DAILY_CHECK_GAP_MS))),
      ),
    )
    .returning({ verified: statusPages.customDomainVerified, organizationId: statusPages.organizationId });
  if (!row) return { held: false, released: false };
  if (row.verified) return { held: true, released: false };
  console.warn("Status page custom domain released: no ownership proof", { statusPageId: pageId });
  await logAuditEvent({
    organizationId: row.organizationId,
    action: "status_page_domain_released",
    resource: "status_page",
    resourceId: pageId,
    metadata: { domain, reason: "ownership_proof_missing_7_days" },
    success: true,
  });
  return { held: false, released: true };
}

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
          // A CNAME or lookup problem is only logged and never detaches a published domain. Missing
          // ownership TXT proof on several consecutive days means the domain changed hands, so the
          // verification is cleared and the next owner can claim it.
          const result = await checkStatusPageDomain(page.domain, page.id);
          // An unreachable resolver ("unavailable") is expected behind a proxy that flattens the CNAME; not a warning.
          if (result === "unavailable" || result === "unresolved") console.info("Status page custom domain DNS lookup unavailable", { statusPageId: page.id });
          else if (result !== "valid") console.warn("Status page custom domain DNS check failed", { statusPageId: page.id, result });
          const { held, released } = await recordDomainCheck(page.id, page.domain, result);
          if (released) continue;
          // Cloud: re-register a hostname missing from Cloudflare (self-heal), only while this page still
          // holds the verified domain, its DNS points at us and the org still has custom domains.
          if (held && result === "valid" && isCloudflareSaasEnabled() && (await checkFeatureAvailability(page.organizationId, "customDomains")).available) {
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

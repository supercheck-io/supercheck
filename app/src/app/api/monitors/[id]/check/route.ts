import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { monitors } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { liveMonitor } from "@/lib/deletion/visibility";
import { isPolarEnabled } from "@/lib/feature-flags";
import { subscriptionDeniedResponse } from "@/lib/execution/trial-interval-response";
import { createLogger } from "@/lib/logger/index";
import { getQueues, getRedisConnection } from "@/lib/queue";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { withRedisDeadline } from "@/lib/security/redis-deadline";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { subscriptionService } from "@/lib/services/subscription-service";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

const logger = createLogger({ module: "monitor-check-api" }) as { error: (data: unknown, msg?: string) => void };

/** One extra check per monitor in this time, whoever asks: a check uses the same workers as the schedule. */
const COOLDOWN_SECONDS = 30;
const tooSoon = (seconds = COOLDOWN_SECONDS) => NextResponse.json({ error: "This monitor was checked a moment ago. Try again shortly." }, { status: 429, headers: { "Retry-After": String(seconds) } });

/**
 * POST /api/monitors/[id]/check: run one check now, in each available monitor location.
 * It goes through the monitor's schedule queue, so it is a normal check: it counts for uptime, alerts and incidents.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("monitor", "update", context)) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions to run this check");
    }
    const { id } = await params;
    const [monitor] = isUuid(id)
      ? await db
          .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, enabled: monitors.enabled, target: monitors.target })
          .from(monitors)
          .where(and(eq(monitors.id, id), eq(monitors.projectId, context.project.id), eq(monitors.organizationId, context.organizationId), liveMonitor()))
          .limit(1)
      : [];
    if (!monitor) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    if (monitor.type === "heartbeat") {
      return NextResponse.json({ error: "A heartbeat monitor waits for your service to call it, so there is no check to run" }, { status: 409 });
    }
    if (!monitor.enabled || monitor.status === "paused") {
      return NextResponse.json({ error: "This monitor is paused. Resume it first." }, { status: 409 });
    }
    await subscriptionService.blockUntilSubscribed(context.organizationId);
    // An API key may check no more often than the plan lets a monitor run. A signed-in person keeps the short wait.
    const keySeconds = context.isCliAuth && isPolarEnabled()
      ? (await subscriptionService.getOrganizationPlan(context.organizationId)).minCheckIntervalMinutes * 60
      : 0;

    const { monitorSchedulerQueue } = await getQueues();
    // One job id per time slot, so two people pressing at once start one check. The scheduler reads the monitor
    // again when it runs, so a change or pause made in between still counts.
    const now = Date.now();
    const slot = Math.floor(now / (COOLDOWN_SECONDS * 1000));
    const jobId = `check-now-${monitor.id}-${slot}`;
    const redis = await getRedisConnection();
    const token = randomUUID();
    const held: string[] = [];
    const take = async (key: string, seconds: number) => {
      const taken = await withRedisDeadline(redis, () => redis.set(key, token, "EX", seconds, "NX"));
      if (taken) held.push(key);
      return !!taken;
    };
    // A request that starts no check leaves no wait behind.
    const release = async () => {
      for (const key of held) {
        await withRedisDeadline(redis, () => redis.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, key, token,
        ));
      }
    };
    // Per monitor, not per key, so a second API key does not get round it.
    const apiKey = `monitor:check-now:api:${monitor.id}`;
    if (keySeconds > COOLDOWN_SECONDS && !(await take(apiKey, keySeconds))) {
      const left = await withRedisDeadline(redis, () => redis.ttl(apiKey));
      return tooSoon(left > 0 ? left : keySeconds);
    }
    const previous = await monitorSchedulerQueue.getJob(`check-now-${monitor.id}-${slot - 1}`);
    if ((previous && now - previous.timestamp < COOLDOWN_SECONDS * 1000) || (await monitorSchedulerQueue.getJob(jobId))) {
      await release();
      return tooSoon();
    }
    // Also cover concurrent requests straddling a slot boundary before either job exists.
    if (!(await take(`monitor:check-now:${monitor.id}`, COOLDOWN_SECONDS))) {
      await release();
      return tooSoon();
    }
    try {
      await monitorSchedulerQueue.add(
        `check-now-${monitor.id}`,
        { monitorId: monitor.id, jobData: { monitorId: monitor.id, type: monitor.type, target: monitor.target }, retryLimit: 3 },
        { jobId, removeOnComplete: { age: COOLDOWN_SECONDS * 2 }, removeOnFail: { age: 3600, count: 100 } },
      );
    } catch (error) {
      await release();
      throw error;
    }
    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "monitor_check_requested",
      resource: "monitor",
      resourceId: monitor.id,
      metadata: { monitorName: monitor.name, projectId: context.project.id },
      success: true,
    });
    return NextResponse.json({ success: true, message: "Check started", requestedAt: new Date(now).toISOString() }, { status: 202 });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    const denied = subscriptionDeniedResponse(error);
    if (denied) return denied;
    logger.error({ err: error }, "Could not start a monitor check");
    return NextResponse.json({ error: "Could not start the check" }, { status: 500 });
  }
}

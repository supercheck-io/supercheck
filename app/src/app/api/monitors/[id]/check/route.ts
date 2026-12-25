import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { monitors } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { liveMonitor } from "@/lib/deletion/visibility";
import { subscriptionDeniedResponse } from "@/lib/execution/trial-interval-response";
import { createLogger } from "@/lib/logger/index";
import { getQueues } from "@/lib/queue";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { subscriptionService } from "@/lib/services/subscription-service";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

const logger = createLogger({ module: "monitor-check-api" }) as { error: (data: unknown, msg?: string) => void };

/** One extra check per monitor in this time, whoever asks: a check uses the same workers as the schedule. */
const COOLDOWN_SECONDS = 30;

/**
 * POST /api/monitors/[id]/check: run one check now, in every location of the monitor.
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

    const { monitorSchedulerQueue } = await getQueues();
    // One job id per time slot, so two people pressing at once start one check. The scheduler reads the monitor
    // again when it runs, so a change or pause made in between still counts.
    const now = Date.now();
    const slot = Math.floor(now / (COOLDOWN_SECONDS * 1000));
    const jobId = `check-now-${monitor.id}-${slot}`;
    const previous = await monitorSchedulerQueue.getJob(`check-now-${monitor.id}-${slot - 1}`);
    if ((previous && now - previous.timestamp < COOLDOWN_SECONDS * 1000) || (await monitorSchedulerQueue.getJob(jobId))) {
      return NextResponse.json({ error: "This monitor was checked a moment ago. Try again shortly." }, { status: 429, headers: { "Retry-After": String(COOLDOWN_SECONDS) } });
    }
    await monitorSchedulerQueue.add(
      `check-now-${monitor.id}`,
      { monitorId: monitor.id, jobData: { monitorId: monitor.id, type: monitor.type, target: monitor.target }, retryLimit: 3 },
      { jobId, removeOnComplete: { age: COOLDOWN_SECONDS * 2 }, removeOnFail: { age: 3600, count: 100 } },
    );
    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "monitor_check_requested",
      resource: "monitor",
      resourceId: monitor.id,
      metadata: { monitorName: monitor.name, projectId: context.project.id },
      success: true,
    });
    return NextResponse.json({ success: true, message: "Check started" }, { status: 202 });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    const denied = subscriptionDeniedResponse(error);
    if (denied) return denied;
    logger.error({ err: error }, "Could not start a monitor check");
    return NextResponse.json({ error: "Could not start the check" }, { status: 500 });
  }
}

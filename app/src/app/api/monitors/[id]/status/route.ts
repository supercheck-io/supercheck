import { liveMonitor } from "@/lib/deletion/visibility";
import { isUuid } from "@/lib/uuid";
import { notInDeletedProject } from "@/lib/middleware/plan-limit-lock";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { monitors, projects } from "@/db/schema";
import { and, eq, ne, sql } from "drizzle-orm";
import { isAuthError, requireAuthContext, authErrorStatus } from "@/lib/auth-context";
import { resumeRefusalResponse, withResumeWithinPlan } from "@/lib/middleware/plan-enforcement";
import { ensureSubscribedForResume, monitorResumeBlockedResponse, subscriptionDeniedResponse } from "@/lib/execution/trial-interval-response";
import { hasPermissionForUser, forbiddenOrNotFound } from '@/lib/rbac/middleware';
import { logAuditEvent } from "@/lib/audit-logger";
import { assertAgentMonitorRunnable, thrownStatusResponse } from "@/lib/monitor-write";
import { reconcileMonitorSchedule } from "@/lib/monitor-schedule-reconcile";
import { createLogger } from "@/lib/logger/index";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

const MAX_BODY_BYTES = 16 * 1024;

const logger = createLogger({ module: "monitor-status-api" }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const params = await context.params;
  const { id } = params;

  try {
    const { userId, project: activeProject, isCliAuth } = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    let data;
    const read = await readJsonBody(request, MAX_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    data = read.body;
    const { status } = data;

    if (!status || !["up", "down", "paused", "pending"].includes(status)) {
      return NextResponse.json(
        { error: "Invalid status value. Must be 'up', 'down', 'paused' or 'pending'." },
        { status: 400 }
      );
    }

    // Get current monitor status for audit logging
    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    // A soft-deleted project's monitors are gone for the user; they must not be resumable here.
    const currentMonitor = await db.query.monitors.findFirst({
      where: and(eq(monitors.id, id), liveMonitor(), notInDeletedProject(monitors.projectId)),
    });

    if (!currentMonitor) {
      return NextResponse.json(
        { error: "Monitor not found" },
        { status: 404 }
      );
    }

    if (isCliAuth && activeProject.id !== currentMonitor.projectId) {
      return NextResponse.json({ error: "CLI token does not authorize this project" }, { status: 403 });
    }
    // A session sees only its active project's monitors, like the monitor's results and stats.
    if (currentMonitor.projectId !== activeProject.id) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // Check permission to manage/update monitor
    if (!currentMonitor.organizationId || !currentMonitor.projectId) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }
    if (currentMonitor.organizationId && currentMonitor.projectId) {
      const canManage = await hasPermissionForUser(userId, 'monitor', 'manage', {
        organizationId: currentMonitor.organizationId,
        projectId: currentMonitor.projectId,
      });

      if (!canManage) {
        const canUpdate = await hasPermissionForUser(userId, 'monitor', 'update', {
          organizationId: currentMonitor.organizationId,
          projectId: currentMonitor.projectId,
        });

        if (!canUpdate) {
          return await forbiddenOrNotFound(userId, currentMonitor.organizationId, "Insufficient permissions to manage monitor", "Monitor not found");
        }
      }
    }

    // A trial that ended pauses monitors; only subscribing may undo that.
    const resumeBlocked = await monitorResumeBlockedResponse(currentMonitor.organizationId, currentMonitor.status, { status });
    if (resumeBlocked) return resumeBlocked;

    // Resuming an agent-test monitor needs workers with the agent fixture in each of its locations.
    if (currentMonitor.status === "paused" && status !== "paused") {
      try {
        await assertAgentMonitorRunnable(currentMonitor);
      } catch (error) {
        const thrown = thrownStatusResponse(error);
        if (thrown) return thrown;
        throw error;
      }
    }

    // Update the monitor status in the database. Hold the live project row (FOR SHARE) so a
    // concurrent project delete cannot pause the monitor and then be overwritten by this write.
    const { organizationId: monitorOrgId, projectId: monitorProjectId } = currentMonitor;
    const write = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
      const [liveProject] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, monitorProjectId), ne(projects.status, 'deleted')))
        .for('share');
      if (!liveProject) return undefined;
      // One status write at a time per monitor.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`monitor-status:${id}`}))`);
      const [updated] = await tx
        .update(monitors)
        .set({
          status: status,
          // The scheduler skips a monitor with enabled=false, so the two move together (as in PATCH /api/monitors/{id}).
          enabled: status !== "paused",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(monitors.id, id),
            eq(monitors.organizationId, monitorOrgId),
            eq(monitors.projectId, monitorProjectId),
          ),
        )
        .returning();
      if (!updated) return undefined;

      return updated;
    };
    // Turning a paused monitor back on takes a plan slot: count and write under the plan-limit lock.
    let updatedMonitor;
    if (status !== 'paused') {
      let resumed;
      try {
        // A concurrent trial-end pause can make the pre-lock status stale: re-check subscription access under the lock.
        resumed = await withResumeWithinPlan(monitorOrgId, 'monitor', id, write, () => ensureSubscribedForResume(monitorOrgId));
      } catch (error) {
        const denied = subscriptionDeniedResponse(error);
        if (denied) return denied;
        throw error;
      }
      const refusal = resumeRefusalResponse(resumed);
      if (refusal) return refusal;
      updatedMonitor = resumed.ok ? resumed.value : undefined;
    } else {
      updatedMonitor = await db.transaction(write);
    }

    if (!updatedMonitor) {
      return NextResponse.json(
        { error: "Monitor not found" },
        { status: 404 }
      );
    }

    // Always bring the scheduler to the committed state (never decided from the pre-write read). Idempotent and
    // serialized per monitor, so a stale request or a retry cannot leave a schedule the row does not call for.
    // If it fails the status is already saved; a retry converges, and the app's startup scheduler sync and the
    // worker's paused guard cover the gap meanwhile.
    try {
      await reconcileMonitorSchedule(id, monitorProjectId);
    } catch (error) {
      logger.error({ err: error, monitorId: id }, "Monitor status saved but its schedule could not be updated");
      return NextResponse.json(
        { error: "Status saved, but updating the check schedule failed. Retry the request to reconcile it." },
        { status: 503 },
      );
    }

    // Log the audit event only for human actions (pause/unpause), not automated status changes
    const humanActions = ['paused'];
    const isHumanAction = humanActions.includes(status) || 
                         (currentMonitor.status === 'paused' && ['up', 'down', 'pending'].includes(status));
    
    if (isHumanAction) {
      await logAuditEvent({
        userId,
        organizationId: updatedMonitor.organizationId || undefined,
        action: status === 'paused' ? 'monitor_paused' : 
                currentMonitor.status === 'paused' ? 'monitor_resumed' : 
                `monitor_status_${status}`,
        resource: 'monitor',
        resourceId: id,
        metadata: {
          monitorName: updatedMonitor.name,
          previousStatus: currentMonitor.status,
          newStatus: status,
          projectId: updatedMonitor.projectId
        },
        success: true
      });
    }

    return NextResponse.json({ 
      success: true,
      id,
      status: updatedMonitor.status,
      updatedAt: updatedMonitor.updatedAt,
    });
    
  } catch (error) {
    if (isAuthError(error)) {
      const status = authErrorStatus(error);
      return NextResponse.json({ error: error instanceof Error ? error.message : "Authentication required" }, { status });
    }
    logger.error({ err: error }, "Error updating monitor status");
    return NextResponse.json(
      { error: "Failed to update monitor status" },
      { status: 500 }
    );
  }
}

import { logAuditEvent } from "@/lib/audit-logger";
import { liveMonitor } from "@/lib/deletion/visibility";
import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import {
  monitorNotificationSettings,
  notificationProviders,
  monitors,
} from "@/db/schema";
import { eq, and, count } from "drizzle-orm";
import { hasPermissionForUser, forbiddenOrNotFound } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { AlertConfigConflictError, lockMonitorRow, mirrorProviderRowsToAlertConfig } from "@/lib/monitor-write";
import { createLogger } from "@/lib/logger/index";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

const MAX_BODY_BYTES = 16 * 1024;

const logger = createLogger({ module: "monitor-notifications-api" }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const params = await context.params;
  const { id } = params;
  if (!id) {
    return NextResponse.json(
      { error: "Monitor ID is required" },
      { status: 400 }
    );
  }

  try {
    // Require authentication (supports both Bearer tokens and session cookies)
    const { userId, project: activeProject } = await requireAuthContext();

    // Get monitor to check permissions
    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    const monitor = await db.query.monitors.findFirst({
      where: and(eq(monitors.id, id), liveMonitor()),
      columns: { organizationId: true, projectId: true },
    });

    if (!monitor) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // A session sees only its active project's monitors, like the monitor's results and stats.
    if (monitor.projectId !== activeProject.id) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // Check if user has permission to view this monitor's notifications
    const canView = await hasPermissionForUser(userId, "monitor", "view", {
      organizationId: monitor.organizationId || undefined,
      projectId: monitor.projectId || undefined,
    });

    if (!canView) {
      return await forbiddenOrNotFound(userId, monitor.organizationId, "Insufficient permissions to view monitor notifications", "Monitor not found");
    }

    // Get all notification providers linked to this monitor
    // SECURITY: Do NOT return provider config (contains encrypted secrets)
    const linkedProviders = await db
      .select({
        providerId: monitorNotificationSettings.notificationProviderId,
        providerType: notificationProviders.type,
        providerName: notificationProviders.name,
        createdAt: monitorNotificationSettings.createdAt,
      })
      .from(monitorNotificationSettings)
      .innerJoin(
        notificationProviders,
        eq(
          monitorNotificationSettings.notificationProviderId,
          notificationProviders.id
        )
      )
      .where(eq(monitorNotificationSettings.monitorId, id));

    return NextResponse.json(linkedProviders);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error, monitorId: id }, "Error fetching notification settings");
    return NextResponse.json(
      { error: "Failed to fetch notification settings" },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const params = await context.params;
  const { id } = params;
  if (!id) {
    return NextResponse.json(
      { error: "Monitor ID is required" },
      { status: 400 }
    );
  }

  try {
    // Require authentication (supports both Bearer tokens and session cookies)
    const { userId, project: activeProject, isCliAuth } = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;

    // Get monitor to check permissions
    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    const monitor = await db.query.monitors.findFirst({
      where: and(eq(monitors.id, id), liveMonitor()),
      columns: { organizationId: true, projectId: true, name: true },
    });

    if (!monitor) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // A session sees only its active project's monitors, like the monitor's results and stats.
    if (monitor.projectId !== activeProject.id) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // Check if user has permission to update monitor notifications
    const canUpdate = await hasPermissionForUser(userId, "monitor", "update", {
      organizationId: monitor.organizationId || undefined,
      projectId: monitor.projectId || undefined,
    });

    if (!canUpdate) {
      return await forbiddenOrNotFound(userId, monitor.organizationId, "Insufficient permissions to update monitor notifications", "Monitor not found");
    }

    let rawBody: unknown;
    const read = await readJsonBody(request, MAX_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    rawBody = read.body;
    const { notificationProviderId } = rawBody as Record<string, any>;

    if (typeof notificationProviderId !== "string" || !isUuid(notificationProviderId)) {
      return NextResponse.json(
        { error: "Notification provider ID is required" },
        { status: 400 }
      );
    }

    // SECURITY: Validate that the notification provider belongs to the same org/project as the monitor
    const provider = await db.query.notificationProviders.findFirst({
      where: and(
        eq(notificationProviders.id, notificationProviderId),
        eq(notificationProviders.organizationId, monitor.organizationId || ""),
        eq(notificationProviders.projectId, monitor.projectId || "")
      ),
      columns: { id: true },
    });

    if (!provider) {
      return NextResponse.json(
        { error: "Notification provider not found or does not belong to this project" },
        { status: 404 }
      );
    }

    // Same per-monitor channel cap as monitor create/update
    const maxMonitorChannels = parseInt(
      process.env.MAX_MONITOR_NOTIFICATION_CHANNELS || "10",
      10,
    );

    // Create the link and mirror the list into alertConfig in one transaction, so the UI and the worker agree.
    const newLink = await db.transaction(async (tx) => {
      await lockMonitorRow(tx, id);
      // Checked under the row lock so two concurrent links cannot both pass and hit the unique constraint.
      const existingLink = await tx.query.monitorNotificationSettings.findFirst({
        where: and(
          eq(monitorNotificationSettings.monitorId, id),
          eq(monitorNotificationSettings.notificationProviderId, notificationProviderId),
        ),
      });
      if (existingLink) return "exists" as const;
      const currentLinks = await tx
        .select({ value: count() })
        .from(monitorNotificationSettings)
        .where(eq(monitorNotificationSettings.monitorId, id));
      if ((currentLinks[0]?.value ?? 0) + 1 > maxMonitorChannels) {
        return null;
      }
      const [link] = await tx
        .insert(monitorNotificationSettings)
        .values({ monitorId: id, notificationProviderId })
        .returning();
      await mirrorProviderRowsToAlertConfig(tx, id);
      return link;
    });

    if (newLink === "exists") {
      return NextResponse.json(
        { error: "Monitor is already linked to this notification provider" },
        { status: 409 }
      );
    }

    if (!newLink) {
      return NextResponse.json(
        {
          error: `You can only select up to ${maxMonitorChannels} notification channels`,
        },
        { status: 400 },
      );
    }

    await logAuditEvent({
      userId,
      organizationId: monitor.organizationId ?? undefined,
      action: "monitor_channel_linked",
      resource: "monitor",
      resourceId: id,
      metadata: { monitorName: monitor.name, notificationProviderId, projectId: monitor.projectId },
      success: true,
    });
    return NextResponse.json(newLink, { status: 201 });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    if (error instanceof AlertConfigConflictError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    logger.error({ err: error, monitorId: id }, "Error linking notification provider");
    return NextResponse.json(
      { error: "Failed to link notification provider" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const params = await context.params;
  const { id } = params;
  if (!id) {
    return NextResponse.json(
      { error: "Monitor ID is required" },
      { status: 400 }
    );
  }

  try {
    // Require authentication (supports both Bearer tokens and session cookies)
    const { userId, project: activeProject, isCliAuth } = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;

    // Get monitor to check permissions
    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    const monitor = await db.query.monitors.findFirst({
      where: and(eq(monitors.id, id), liveMonitor()),
      columns: { organizationId: true, projectId: true, name: true },
    });

    if (!monitor) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // A session sees only its active project's monitors, like the monitor's results and stats.
    if (monitor.projectId !== activeProject.id) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // Check if user has permission to update monitor notifications
    const canUpdate = await hasPermissionForUser(userId, "monitor", "update", {
      organizationId: monitor.organizationId || undefined,
      projectId: monitor.projectId || undefined,
    });

    if (!canUpdate) {
      return await forbiddenOrNotFound(userId, monitor.organizationId, "Insufficient permissions to update monitor notifications", "Monitor not found");
    }

    // The documented form is the query parameter; a JSON body with the same name works too.
    let notificationProviderId: unknown = request.nextUrl.searchParams.get("notificationProviderId");
    if (notificationProviderId === null) {
      const read = await readJsonBody(request, MAX_BODY_BYTES);
      if (read instanceof NextResponse) return read;
      notificationProviderId = (read.body as Record<string, unknown>).notificationProviderId;
    }

    if (typeof notificationProviderId !== "string" || !isUuid(notificationProviderId)) {
      return NextResponse.json(
        { error: "Notification provider ID is required" },
        { status: 400 }
      );
    }

    // Remove the link and mirror the list into alertConfig in one transaction.
    const deletedLink = await db.transaction(async (tx) => {
      await lockMonitorRow(tx, id);
      const [deleted] = await tx
        .delete(monitorNotificationSettings)
        .where(
          and(
            eq(monitorNotificationSettings.monitorId, id),
            eq(monitorNotificationSettings.notificationProviderId, notificationProviderId),
          ),
        )
        .returning();
      if (deleted) await mirrorProviderRowsToAlertConfig(tx, id);
      return deleted;
    });

    if (!deletedLink) {
      return NextResponse.json({ error: "Link not found" }, { status: 404 });
    }

    await logAuditEvent({
      userId,
      organizationId: monitor.organizationId ?? undefined,
      action: "monitor_channel_unlinked",
      resource: "monitor",
      resourceId: id,
      metadata: { monitorName: monitor.name, notificationProviderId, projectId: monitor.projectId },
      success: true,
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    if (error instanceof AlertConfigConflictError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    logger.error({ err: error, monitorId: id }, "Error unlinking notification provider");
    return NextResponse.json(
      { error: "Failed to unlink notification provider" },
      { status: 500 }
    );
  }
}

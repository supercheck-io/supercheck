import { liveMonitor } from "@/lib/deletion/visibility";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import {
  statusPages,
  statusPageComponents,
  statusPageComponentMonitors,
  monitors,
  incidents,
  statusPageSubscribers,
} from "@/db/schema";
import { eq, and, ne, isNull, inArray, sql } from "drizzle-orm";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { monitorTargetForRead } from "@/lib/monitor-read-config";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { generateProxyUrl } from "@/lib/asset-proxy";
import { logAuditEvent } from "@/lib/audit-logger";
import {
  getStatusPageRuntimeConfig,
} from "@/lib/status-page-domain";
import { z } from "zod";
import {
  findServerManagedKeyError,
  httpStatusForServiceError,
  checkPublishPreconditions,
  setStatusPagePublished,
  statusPageSettingsFieldsSchema,
  toStatusPageDto,
  updateStatusPageSettings,
} from "@/lib/status-pages/service";
import { deleteStatusPageWithLinks } from "@/lib/resource-deletion/linked-records";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
// UUID validation schema
const uuidSchema = z.string().uuid("Invalid status page ID format");

type RouteContext = {
  params: Promise<{
    id: string;
  }>;
};

/**
 * GET /api/status-pages/[id]
 * Fetches a single status page with all related data (monitors, components, permissions).
 * Used by React Query hooks for client-side data fetching with caching.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const statusPageRuntimeConfig = getStatusPageRuntimeConfig(
      request.headers.get("x-forwarded-host") || request.headers.get("host")
    );
    const { id } = await context.params;

    // Validate UUID format
    const validationResult = uuidSchema.safeParse(id);
    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Invalid status page ID" },
        { status: 400 }
      );
    }

    const authCtx = await requireAuthContext();
    const { project, organizationId } = authCtx;
    const targetProjectId = project.id;

    // Check permission to view status pages
    const canView = checkPermissionWithContext("status_page", "view", authCtx);

    if (!canView) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    // Check update permission
    const canUpdate = checkPermissionWithContext("status_page", "update", authCtx);

    // Fetch the status page
    const statusPage = await db.query.statusPages.findFirst({
      where: and(
        eq(statusPages.id, id),
        eq(statusPages.organizationId, organizationId),
        eq(statusPages.projectId, targetProjectId)
      ),
    });

    if (!statusPage) {
      return NextResponse.json(
        { error: "Status page not found" },
        { status: 404 }
      );
    }

    // Fetch components with monitors using eager loading
    const components = await db.query.statusPageComponents.findMany({
      where: eq(statusPageComponents.statusPageId, id),
      orderBy: (components, { asc }) => [
        asc(components.position),
        asc(components.createdAt),
      ],
      with: {
        monitors: {
          with: {
            monitor: {
              columns: {
                id: true,
                name: true,
                type: true,
                status: true,
                target: true,
                frequencyMinutes: true,
                enabled: true,
                createdAt: true,
                updatedAt: true,
              },
            },
          },
        },
      },
    });

    // Fetch all monitors for the project (for adding to components)
    const projectMonitors = await db.query.monitors.findMany({
      where: and(eq(monitors.projectId, targetProjectId), liveMonitor()),
      orderBy: (monitors, { asc }) => [asc(monitors.name)],
      columns: {
        id: true,
        name: true,
        type: true,
        status: true,
        frequencyMinutes: true,
        enabled: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    // Fetch overview stats
    const [activeIncidentsResult] = await db
      .select({ count: sql<number>`count(*)` })
      .from(incidents)
      .where(
        and(
          eq(incidents.statusPageId, id),
          ne(incidents.status, "resolved")
        )
      );

    const [subscribersResult] = await db
      .select({ count: sql<number>`count(*)` })
      .from(statusPageSubscribers)
      .where(
        and(
          eq(statusPageSubscribers.statusPageId, id),
          isNull(statusPageSubscribers.purgeAt)
        )
      );

    // Count distinct monitors linked to this status page that are in a failed state
    const [failedMonitorsResult] = await db
      .select({ count: sql<number>`count(distinct ${monitors.id})` })
      .from(statusPageComponentMonitors)
      .innerJoin(
        statusPageComponents,
        eq(statusPageComponentMonitors.componentId, statusPageComponents.id)
      )
      .innerJoin(
        monitors,
        eq(statusPageComponentMonitors.monitorId, monitors.id)
      )
      .where(
        and(
          eq(statusPageComponents.statusPageId, id),
          inArray(monitors.status, ["down", "error"])
        )
      );

    // Monitor targets can embed credentials; show them only to monitor updaters
    const canUpdateMonitors = checkPermissionWithContext("monitor", "update", authCtx);

    // Transform components data
    const componentsWithMonitors = components.map((component) => {
      const linkedMonitors = component.monitors
        .filter((assoc) => assoc.monitor)
        .map((assoc) => ({
          ...assoc.monitor,
          target: monitorTargetForRead(assoc.monitor.target, canUpdateMonitors),
          weight: assoc.weight,
        }));

      return {
        ...component,
        monitors: linkedMonitors,
        monitorIds: linkedMonitors.map((m) => m.id),
      };
    });

    // Generate proxy URLs for logo assets
    const faviconUrl = generateProxyUrl(statusPage.faviconLogo);
    const logoUrl = generateProxyUrl(statusPage.transactionalLogo);
    const coverUrl = generateProxyUrl(statusPage.heroCover);

    // Return consolidated response with all needed data
    return NextResponse.json({
      statusPage: {
        ...statusPage,
        faviconLogo: faviconUrl,
        transactionalLogo: logoUrl,
        heroCover: coverUrl,
        createdAt: statusPage.createdAt?.toISOString() ?? null,
        updatedAt: statusPage.updatedAt?.toISOString() ?? null,
      },
      statusPageDomain: statusPageRuntimeConfig.domain,
      statusPageCnameTarget: statusPageRuntimeConfig.customDomainTarget,
      components: componentsWithMonitors,
      monitors: projectMonitors,
      canUpdate,
      stats: {
        activeIncidents: Number(activeIncidentsResult?.count ?? 0),
        subscribers: Number(subscribersResult?.count ?? 0),
        failedMonitors: Number(failedMonitorsResult?.count ?? 0),
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error fetching status page:", error);

    const isDevelopment = process.env.NODE_ENV === "development";

    return NextResponse.json(
      {
        error: "Failed to fetch status page",
        details: isDevelopment ? (error as Error).message : undefined,
      },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/status-pages/[id]
 * Deletes a status page. DB cascade handles related components and monitors.
 */
export async function DELETE(
  request: NextRequest,
  context: RouteContext
) {
  try {
    const { id } = await context.params;

    const validationResult = uuidSchema.safeParse(id);
    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Invalid status page ID format" },
        { status: 400 }
      );
    }

    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;
    const { userId, project, organizationId } = authCtx;

    const canDelete = checkPermissionWithContext("status_page", "delete", authCtx);
    if (!canDelete) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to delete status pages");
    }

    // Verify ownership
    const [statusPage] = await db
      .select({ id: statusPages.id, name: statusPages.name, subdomain: statusPages.subdomain })
      .from(statusPages)
      .where(
        and(
          eq(statusPages.id, id),
          eq(statusPages.organizationId, organizationId),
          eq(statusPages.projectId, project.id)
        )
      )
      .limit(1);

    if (!statusPage) {
      return NextResponse.json({ error: "Status page not found" }, { status: 404 });
    }

    // Delete (cascade handles components and component-monitor associations)
    await deleteStatusPageWithLinks(id, organizationId, project.id);

    await logAuditEvent({
      userId,
      organizationId,
      action: "status_page_deleted",
      resource: "status_page",
      resourceId: id,
      metadata: {
        statusPageName: statusPage.name,
        subdomain: statusPage.subdomain,
        projectId: project.id,
      },
      success: true,
    });

    return NextResponse.json({ success: true, message: "Status page deleted successfully" });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error deleting status page:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

const updateBodySchema = statusPageSettingsFieldsSchema
  .extend({ status: z.enum(["draft", "published", "archived"]).optional() })
  .strict();

/**
 * PUT /api/status-pages/[id]
 * Updates any subset of the status page settings and, optionally, its status
 * ("draft" | "published" | "archived"). Publish preconditions are checked first, then settings
 * are applied, then status.
 */
export async function PUT(request: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;

    if (!uuidSchema.safeParse(id).success) {
      return NextResponse.json({ error: "Invalid status page ID format" }, { status: 400 });
    }

    const authCtx = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, authCtx.isCliAuth);
    if (originError) return originError;

    if (!checkPermissionWithContext("status_page", "update", authCtx)) {
      return await permissionDeniedResponse(authCtx.organizationId, "Insufficient permissions to update status pages");
    }

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body: unknown = read.body;

    const managedKeyError = findServerManagedKeyError(body);
    if (managedKeyError) {
      return NextResponse.json({ error: managedKeyError }, { status: 400 });
    }

    const parsed = updateBodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid request body" },
        { status: 400 }
      );
    }

    const { status, ...settings } = parsed.data;
    if (status === undefined && Object.keys(settings).length === 0) {
      return NextResponse.json({ error: "No fields to update" }, { status: 400 });
    }

    const svcCtx = {
      userId: authCtx.userId,
      organizationId: authCtx.organizationId,
      projectId: authCtx.project.id,
      projectName: authCtx.project.name,
    };

    // A request that would fail publishing must write nothing, so check the publish
    // preconditions before applying settings.
    if (status === "published") {
      const preconditions = await checkPublishPreconditions(svcCtx, id);
      if (!preconditions.ok) {
        return NextResponse.json(
          { error: preconditions.message },
          { status: httpStatusForServiceError(preconditions.code) }
        );
      }
    }

    let settingsApplied = false;
    if (Object.keys(settings).length > 0) {
      const result = await updateStatusPageSettings(svcCtx, id, settings);
      if (!result.ok) {
        return NextResponse.json(
          { error: result.message },
          { status: httpStatusForServiceError(result.code) }
        );
      }
      settingsApplied = true;
    }

    if (status !== undefined) {
      const result = await setStatusPagePublished(svcCtx, id, status);
      if (!result.ok) {
        return NextResponse.json(
          {
            error: settingsApplied
              ? `Settings were saved, but the status change failed: ${result.message}`
              : result.message,
          },
          { status: httpStatusForServiceError(result.code) }
        );
      }
    }

    const statusPage = await db.query.statusPages.findFirst({
      where: and(
        eq(statusPages.id, id),
        eq(statusPages.organizationId, authCtx.organizationId),
        eq(statusPages.projectId, authCtx.project.id)
      ),
    });
    if (!statusPage) {
      return NextResponse.json({ error: "Status page not found" }, { status: 404 });
    }

    return NextResponse.json({ statusPage: toStatusPageDto(statusPage) });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error updating status page:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

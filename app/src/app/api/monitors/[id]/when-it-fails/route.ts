import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";

import { monitors } from "@/db/schema";
import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { liveMonitor } from "@/lib/deletion/visibility";
import { loadMonitorWhenItFails } from "@/lib/monitor-when-it-fails";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

const notFound = () => NextResponse.json({ error: "Monitor not found" }, { status: 404 });

/** The "When it fails" line of the monitor page. A part the person may not see is null, never empty. */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("monitor", "view", context)) return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    const scope = { organizationId: context.organizationId, projectId: context.project.id };
    const [monitor] = await db.select({ id: monitors.id }).from(monitors)
      .where(and(eq(monitors.id, id), liveMonitor(), eq(monitors.organizationId, scope.organizationId), eq(monitors.projectId, scope.projectId)))
      .limit(1);
    if (!monitor) return notFound();
    return NextResponse.json(await loadMonitorWhenItFails(scope, monitor.id, {
      channels: checkPermissionWithContext("notification", "view", context),
      services: checkPermissionWithContext("sre_service", "view", context),
      statusPages: checkPermissionWithContext("status_page", "view", context),
    }));
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Error loading what a monitor failure does:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

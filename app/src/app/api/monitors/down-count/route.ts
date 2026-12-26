import { NextResponse } from "next/server";
import { and, count, eq } from "drizzle-orm";

import { monitors } from "@/db/schema";
import { db } from "@/utils/db";
import { liveMonitor } from "@/lib/deletion/visibility";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorResponse } from "@/lib/auth-context";

/** Monitors that are down in the current project, for the sidebar badge (same count as the Monitors page). */
export async function GET() {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("monitor", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }
    const [row] = await db
      .select({ down: count() })
      .from(monitors)
      .where(and(
        eq(monitors.status, "down"),
        eq(monitors.projectId, context.project.id),
        eq(monitors.organizationId, context.organizationId),
        liveMonitor(),
      ));
    const response = NextResponse.json({ down: Number(row?.down ?? 0) });
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Monitor down count error:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Failed to count monitors" }, { status: 500 });
  }
}

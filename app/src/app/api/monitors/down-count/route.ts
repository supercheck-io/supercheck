import { NextResponse } from "next/server";
import { and, count, eq, sql } from "drizzle-orm";

import { monitors } from "@/db/schema";
import { db } from "@/utils/db";
import { liveMonitor } from "@/lib/deletion/visibility";
import { monitorState } from "@/lib/mobile/home";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorResponse } from "@/lib/auth-context";

/** Monitors that are down in the current project, for the sidebar badge (same count as the Command Center: not in planned maintenance, not paused). */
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
        sql`${monitorState(new Date())} = 'down'`,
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

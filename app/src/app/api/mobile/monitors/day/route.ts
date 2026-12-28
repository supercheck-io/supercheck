import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { getMonitorDays } from "@/lib/monitor-day";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";

const MAX_MONITORS = 100;

/** The 24-hour bars of the monitors named in `ids`. Apart from the list, so the list never waits for them. */
export async function GET(request: Request) {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("monitor", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }
    const ids = [...new Set((new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean))];
    if (!ids.length || ids.length > MAX_MONITORS || !ids.every(isUuid)) {
      return NextResponse.json({ error: `Name 1 to ${MAX_MONITORS} monitors` }, { status: 400 });
    }
    const days = await getMonitorDays({ organizationId: context.organizationId, projectId: context.project.id }, ids);
    return NextResponse.json({ monitors: days }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Mobile monitor day error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load the last 24 hours" }, { status: 500 });
  }
}

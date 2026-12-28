import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { getProjectUptime } from "@/lib/command-center/load";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

/** Uptime of the current project over 30 days. Apart from the rest, because it reads more and changes slowly. */
export async function GET() {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("project", "view", context)) return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    return NextResponse.json(await getProjectUptime(context), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Command Center uptime error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load the uptime" }, { status: 500 });
  }
}

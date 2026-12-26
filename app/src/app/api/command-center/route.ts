import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { getCommandCenter } from "@/lib/command-center/load";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

/** What needs the person now, in the current project: the home page. */
export async function GET() {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("project", "view", context)) return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    // It also names incidents of the person's other projects, and a CLI token is for one project.
    if (context.isCliAuth) return NextResponse.json({ error: "This page needs a signed-in browser session; CLI tokens are project-scoped" }, { status: 403 });
    return NextResponse.json(await getCommandCenter(context), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Command Center error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load this project" }, { status: 500 });
  }
}

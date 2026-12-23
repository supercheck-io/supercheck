import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { getMobileRun } from "@/lib/mobile/run";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";

/** Everything the mobile app's run screen shows, in one request. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("job", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }
    const { id } = await params;
    const run = isUuid(id) ? await getMobileRun(context, id) : null;
    if (!run) return NextResponse.json({ error: "Run not found" }, { status: 404 });
    return NextResponse.json(run, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Mobile run error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load this run" }, { status: 500 });
  }
}

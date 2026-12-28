import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { getMobileCheck } from "@/lib/mobile/check";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";

/** One check of a monitor: what it saw, with the screenshot and report of a browser check. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; checkId: string }> }) {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("monitor", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }
    const { id, checkId } = await params;
    const check = isUuid(id) && isUuid(checkId) ? await getMobileCheck(context, id, checkId) : null;
    if (!check) return NextResponse.json({ error: "Check not found" }, { status: 404 });
    return NextResponse.json(check, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Mobile check error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load this check" }, { status: 500 });
  }
}

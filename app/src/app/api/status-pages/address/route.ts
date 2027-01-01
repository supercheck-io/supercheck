import { NextRequest, NextResponse } from "next/server";

import { authErrorStatus, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { checkStatusPageAddress, httpStatusForServiceError } from "@/lib/status-pages/service";
import { isUuid } from "@/lib/uuid";

/**
 * GET /api/status-pages/address?name=harbor-goods&statusPageId=...
 * Whether a status page of this organization can have this address, with a free one close to it when not.
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuthContext();
    if (!checkPermissionWithContext("status_page", "create", auth) && !checkPermissionWithContext("status_page", "update", auth)) {
      return await permissionDeniedResponse(auth.organizationId, "Insufficient permissions to choose a status page address");
    }
    const name = request.nextUrl.searchParams.get("name");
    const statusPageId = request.nextUrl.searchParams.get("statusPageId") ?? undefined;
    if (!name || name.length > 255) return NextResponse.json({ error: "Name parameter is required" }, { status: 400 });
    if (statusPageId !== undefined && !isUuid(statusPageId)) return NextResponse.json({ error: "Invalid status page ID" }, { status: 400 });

    const result = await checkStatusPageAddress(auth, name, statusPageId);
    return result.ok ? NextResponse.json(result.data) : NextResponse.json({ error: result.message }, { status: httpStatusForServiceError(result.code) });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "Authentication required" }, { status: authErrorStatus(error) });
    }
    console.error("Error checking a status page address:", error);
    return NextResponse.json({ error: "Could not check the address" }, { status: 500 });
  }
}

import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { getMobileIncident } from "@/lib/mobile/incident";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";

/** Everything the mobile app's incident screen shows, in one request. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const context = await requireAuthContext();
    if (!checkPermissionWithContext("sre_incident", "view", context)) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }
    const { id } = await params;
    const incident = isUuid(id) ? await getMobileIncident(context, id) : null;
    if (!incident) return NextResponse.json({ error: "Incident not found" }, { status: 404 });
    return NextResponse.json(incident, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Mobile incident error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load this incident" }, { status: 500 });
  }
}

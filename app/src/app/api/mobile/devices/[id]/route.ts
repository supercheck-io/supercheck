import { NextResponse } from "next/server";

import { logAuditEvent } from "@/lib/audit-logger";
import { revokeDevice } from "@/lib/mobile/device";
import { requireAuth } from "@/lib/rbac/middleware";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { isUuid } from "@/lib/uuid";

/** Signs one of the person's own phones out, for example a lost one. */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const crossOrigin = requireSessionSameOrigin(request);
  if (crossOrigin) return crossOrigin;
  let userId: string;
  try {
    ({ userId } = await requireAuth());
  } catch {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const { id } = await params;
  try {
    if (!isUuid(id) || !(await revokeDevice(userId, id))) return NextResponse.json({ error: "Phone not found" }, { status: 404 });
    await logAuditEvent({ userId, action: "mobile_device_signed_out", resource: "mobile_device", resourceId: id, metadata: { from: "web" }, success: true });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Signing a phone out failed:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not sign the phone out" }, { status: 500 });
  }
}

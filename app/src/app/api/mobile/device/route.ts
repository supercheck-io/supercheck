import { NextResponse } from "next/server";

import { logAuditEvent } from "@/lib/audit-logger";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { deviceForApp, deviceUpdateSchema, requireMobileDevice, revokeDevice, updateDevice } from "@/lib/mobile/device";

/** Saves this phone's settings. The app calls it on every open, which also keeps the phone signed in. */
export async function PATCH(request: Request) {
  try {
    const current = await requireMobileDevice();
    if (current instanceof NextResponse) return current;
    const read = await readJsonBody(request, 32 * 1024, { rejectNul: true, optional: true });
    if (read instanceof NextResponse) return read;
    const update = deviceUpdateSchema.safeParse(read.body);
    if (!update.success) return NextResponse.json({ error: update.error.issues[0]?.message ?? "Invalid settings" }, { status: 400 });
    const saved = await updateDevice(current.device, update.data);
    if (!saved) return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    return NextResponse.json({ device: deviceForApp(saved) });
  } catch (error) {
    console.error("Mobile device update failed:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not save your settings" }, { status: 500 });
  }
}

/** Signs this phone out. */
export async function DELETE() {
  try {
    const current = await requireMobileDevice();
    if (current instanceof NextResponse) return current;
    await revokeDevice(current.user.id, current.device.id);
    await logAuditEvent({
      userId: current.user.id,
      action: "mobile_device_signed_out",
      resource: "mobile_device",
      resourceId: current.device.id,
      metadata: { from: "phone" },
      success: true,
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Mobile sign-out failed:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not sign out" }, { status: 500 });
  }
}

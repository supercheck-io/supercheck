import { NextResponse } from "next/server";

import { listDevices } from "@/lib/mobile/device";
import { requireAuth } from "@/lib/rbac/middleware";

/** The person's phones that are signed in to the mobile app. */
export async function GET() {
  let userId: string;
  try {
    ({ userId } = await requireAuth());
  } catch {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  try {
    return NextResponse.json({ devices: await listDevices(userId) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Listing phones failed:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load your phones" }, { status: 500 });
  }
}

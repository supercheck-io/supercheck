import { NextResponse } from "next/server";

import { requireMobileDevice } from "@/lib/mobile/device";
import { getMobileOnCall } from "@/lib/mobile/on-call";

/** The person's shifts and the incidents waiting for them, over all their projects. */
export async function GET() {
  try {
    const current = await requireMobileDevice();
    if (current instanceof NextResponse) return current;
    return NextResponse.json(await getMobileOnCall(current.user.id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Mobile on-call error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load on-call" }, { status: 500 });
  }
}

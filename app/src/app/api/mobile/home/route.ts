import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { requireMobileDevice } from "@/lib/mobile/device";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { getMobileHome } from "@/lib/mobile/home-screen";

/** Everything on the mobile app's Home screen for the current project. */
export async function GET() {
  try {
    // A phone left on this screen would go on as if it still rang.
    if (!isMobileAppEnabled()) {
      const phone = await requireMobileDevice();
      if (phone instanceof NextResponse) return phone;
    }
    const context = await requireAuthContext();
    return NextResponse.json(await getMobileHome(context), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Mobile home error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load this project" }, { status: 500 });
  }
}

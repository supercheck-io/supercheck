import { NextResponse } from "next/server";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { getMobileHome } from "@/lib/mobile/home-screen";

/** Everything on the mobile app's Home screen for the current project. */
export async function GET() {
  try {
    const context = await requireAuthContext();
    return NextResponse.json(await getMobileHome(context), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Mobile home error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load this project" }, { status: 500 });
  }
}

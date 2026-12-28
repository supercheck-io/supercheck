import { NextResponse, type NextRequest } from "next/server";

import { safeErrorFields } from "@/lib/log-safe-error";
import { getImpersonationState } from "@/lib/rbac/middleware";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { rejectBearer, sessionUserId } from "@/lib/setup/route-guard";
import type { CallNumberResult } from "@/lib/on-call/call-number";

/** For the person's own browser session only: no API key or token, and not an admin who is impersonating them. */
export function self(work: (userId: string, request: NextRequest) => Promise<NextResponse>) {
  return async (request: NextRequest) => {
    try {
      const bearer = rejectBearer(request);
      if (bearer) return bearer;
      const originError = request.method === "GET" ? null : requireSessionSameOrigin(request);
      if (originError) return originError;
      const userId = await sessionUserId();
      if (userId instanceof NextResponse) return userId;
      const impersonation = await getImpersonationState();
      if (impersonation === "unknown") return NextResponse.json({ error: "Could not verify your session. Please try again." }, { status: 503 });
      if (impersonation !== "none") return NextResponse.json({ error: "Only the person themselves can see or change their phone number." }, { status: 403 });
      return await work(userId, request);
    } catch (error) {
      console.error("On-call phone number request failed:", safeErrorFields(error));
      return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
  };
}

export const answer = (result: CallNumberResult) => (result.ok ? NextResponse.json({ success: true, ...(result.key ? { call: result.call, key: result.key } : {}) }, { headers: { "Cache-Control": "no-store" } }) : NextResponse.json({ error: result.error }, { status: result.status }));

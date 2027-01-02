import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { authErrorResponse, isAuthError, requireAuthContext } from "@/lib/auth-context";
import { SEARCH_MAX_LENGTH, SEARCH_MIN_LENGTH, searchProject } from "@/lib/project-search";
import { checkSearchRateLimit } from "@/lib/session-security";

// Postgres refuses NUL characters in text.
const querySchema = z.string().trim().min(SEARCH_MIN_LENGTH).max(SEARCH_MAX_LENGTH).refine((text) => !text.includes("\0"));

/** Names in the current project for the command palette, of the types this person may see. */
export async function GET(request: NextRequest) {
  try {
    const context = await requireAuthContext();
    const limit = await checkSearchRateLimit(context.userId);
    if (!limit.allowed) {
      const retryAfter = Math.max(1, Math.ceil(((limit.resetTime ?? 0) - Date.now()) / 1000));
      return NextResponse.json({ error: "Too many searches. Try again shortly." }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
    }
    const query = querySchema.safeParse(request.nextUrl.searchParams.get("q"));
    if (!query.success) {
      return NextResponse.json({ error: `q must be ${SEARCH_MIN_LENGTH} to ${SEARCH_MAX_LENGTH} characters` }, { status: 400 });
    }
    return NextResponse.json({ groups: await searchProject(query.data, context) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isAuthError(error)) return authErrorResponse(error);
    console.error("Search error:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Search failed" }, { status: 500 });
  }
}

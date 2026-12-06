import { NextResponse } from "next/server";
import { checkAdminRateLimit } from "@/lib/session-security";

/** Each accepted call reaches the billing provider (opens a session, changes seats or reads a subscription), so bound it per user. */
const MAX_BILLING_CALLS = 10;
const WINDOW_MS = 10 * 60 * 1000;

/** A 429 response when this user has made too many billing provider calls, otherwise null. */
export async function billingRateLimitResponse(
  userId: string,
  operation: "checkout" | "portal" | "seats" | "reconcile",
): Promise<NextResponse | null> {
  const limit = await checkAdminRateLimit(userId, `billing_${operation}`, MAX_BILLING_CALLS, WINDOW_MS);
  if (limit.allowed) return null;
  const retryAfter = Math.max(1, Math.ceil(((limit.resetTime ?? Date.now() + WINDOW_MS) - Date.now()) / 1000));
  return NextResponse.json(
    { error: "Too many billing requests. Try again in a few minutes." },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );
}

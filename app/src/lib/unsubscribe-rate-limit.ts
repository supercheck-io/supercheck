import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { getClientIP } from "@/lib/session-security";
import { apiKeyRateLimiter } from "@/lib/api-key-rate-limiter";

export const UNSUBSCRIBE_WINDOW_SECONDS = 600;
// One-click POSTs arrive from shared mailbox-provider egress IPs, so leave room for a large send.
const UNSUBSCRIBE_MAX_PER_IP = 120;
const UNSUBSCRIBE_LIMIT_DEADLINE_MS = 2000;

/**
 * Per-IP cap on the public unsubscribe endpoints, counted separately for each `bucket`. Fails open on any limiter failure or a slow Redis:
 * a recipient must always be able to unsubscribe.
 */
export async function withinUnsubscribeLimit(bucket: "status-unsubscribe" | "email-opt-out"): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ip = getClientIP(await headers());
    // No trustworthy IP: a shared bucket would let one caller block everyone, so skip the
    // per-IP cap (as sign-in lockout does). Forged tokens fail the signature check without a lookup.
    if (ip === "unknown") return true;
    const client = createHash("sha256").update(ip).digest("hex");
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), UNSUBSCRIBE_LIMIT_DEADLINE_MS);
    });
    const limit = await Promise.race([
      apiKeyRateLimiter.checkAndIncrement(`${bucket}:${client}`, {
        enabled: true,
        timeWindow: UNSUBSCRIBE_WINDOW_SECONDS,
        maxRequests: UNSUBSCRIBE_MAX_PER_IP,
      }),
      deadline,
    ]);
    if (!limit) {
      console.error("Unsubscribe rate limit check timed out; allowing request.");
      return true;
    }
    return limit.allowed || limit.unavailable === true;
  } catch (error) {
    console.error("Unsubscribe rate limit check failed; allowing request:", error);
    return true;
  } finally {
    clearTimeout(timer);
  }
}

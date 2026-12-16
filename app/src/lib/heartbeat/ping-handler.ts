import { getClientIP, UNKNOWN_CLIENT_IP } from "@/lib/session-security";
import { createLogger } from "@/lib/logger/index";
import { hashHeartbeatToken, isHeartbeatTokenFormat } from "./token";
import { checkHeartbeatRateLimit } from "./rate-limit";
import { recordHeartbeatPing, type HeartbeatPingKind } from "./ping";

const logger = createLogger({ module: "heartbeat-ping" }) as {
  warn: (data: unknown, msg?: string) => void;
};

/** Error name and Postgres code only; safe to log for queries that carry secrets as params. */
export function dbErrorSummary(error: unknown): { errorName: string; causeCode?: string } {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    ...(typeof cause?.code === "string" ? { causeCode: cause.code } : {}),
  };
}

// Chat and mail link previews fetch pasted URLs; they must not count as a run (they still get the same 200).
const LINK_PREVIEW_AGENT =
  /slackbot|slack-imgproxy|msteams|skypeuripreview|microsoftpreview|discordbot|telegrambot|whatsapp|twitterbot|facebookexternalhit|linkedinbot|googleimageproxy|applebot|mattermost-bot/i;

export function isLinkPreviewAgent(userAgent: string | null): boolean {
  return !!userAgent && LINK_PREVIEW_AGENT.test(userAgent);
}

export const HEARTBEAT_MAX_BODY_BYTES = 10_000;

// Chunked uploads carry no Content-Length; count the bytes actually sent, stopping at the cap.
async function bodyExceedsLimit(request: Request): Promise<boolean> {
  if (!request.body) return false;
  const reader = request.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      total += value.byteLength;
      if (total > HEARTBEAT_MAX_BODY_BYTES) return true;
    }
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const OK_HEADERS = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" };

function respond(request: Request, status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(request.method === "HEAD" ? null : body, { status, headers: { ...OK_HEADERS, ...extra } });
}

/**
 * Public heartbeat ping (spec 4.3). Every outcome that is not a rate limit or an oversized body
 * answers the same `200 OK`, so a caller cannot tell a valid token from an invalid one (D16).
 * The body is never stored or parsed. The framework has already buffered it before this runs, so the cap only decides
 * the 413 answer: a declared Content-Length is checked first, otherwise the bytes actually received are counted.
 * The token itself is never logged.
 */
export async function handleHeartbeatPing(
  request: Request,
  token: string,
  kind: HeartbeatPingKind,
  exitCode?: number,
): Promise<Response> {
  const declared = request.headers.get("content-length")?.trim();
  // Only a well-formed length is trusted; a missing or garbled one means counting the bytes.
  const length = declared && /^\d+$/.test(declared) ? Number(declared) : null;
  if (
    (length !== null && length > HEARTBEAT_MAX_BODY_BYTES) ||
    (length === null && (await bodyExceedsLimit(request)))
  ) {
    return respond(request, 413, "Payload Too Large");
  }
  // Link previewers only GET/HEAD; a POST from the same sender (e.g. a Slack workflow) is a real ping.
  const preview = request.method !== "POST" && isLinkPreviewAgent(request.headers.get("user-agent"));
  if (!isHeartbeatTokenFormat(token) || preview) {
    return respond(request, 200, "OK");
  }

  const tokenHash = hashHeartbeatToken(token);
  const ip = getClientIP(request.headers);
  const limit = await checkHeartbeatRateLimit(tokenHash, ip === UNKNOWN_CLIENT_IP ? null : ip);
  if (!limit.allowed) {
    return respond(request, 429, "Too Many Requests", { "Retry-After": String(limit.retryAfterSeconds) });
  }

  try {
    await recordHeartbeatPing(tokenHash, kind, request.headers.get("user-agent"), exitCode);
  } catch (error) {
    // A DB error must not reveal anything either; the hash prefix is enough to correlate.
    logger.warn(
      // Never the message: drizzle query errors embed the params (full token hash, user agent).
      { tokenHashPrefix: tokenHash.slice(0, 8), ...dbErrorSummary(error) },
      "Heartbeat ping not recorded",
    );
    await limit.release();
    // Spread retries so cron jobs that fired together do not retry in step against a failing database.
    return respond(request, 503, "Service Unavailable", { "Retry-After": String(3 + Math.floor(Math.random() * 8)) });
  }
  return respond(request, 200, "OK");
}

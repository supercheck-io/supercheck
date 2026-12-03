import { NextResponse } from "next/server";
import { getSentryBrowserConfig } from "@/lib/sentry-client-config";
import { createLogger } from "@/lib/logger/index";

export const dynamic = "force-dynamic";

const logger = createLogger({ module: "client-events-api" }) as {
  warn: (data: unknown, msg?: string) => void;
};

// Above the browser SDK's compressed replay segments; anything larger is not ours.
const MAX_ENVELOPE_BYTES = 5 * 1024 * 1024;

const notFound = () => new NextResponse(null, { status: 404 });

/**
 * POST /api/client-events
 * Same-origin tunnel for browser error reports, so a missing CORS header on a cross-origin
 * ingest response (edge errors, blockers) can't drop them. Off (404) wherever the browser
 * SDK is off. Forwards only to the configured DSN's project; the envelope cannot pick the host.
 */
export async function POST(request: Request) {
  const dsn = getSentryBrowserConfig(request.headers).dsn;
  if (!dsn) return notFound();

  if (Number(request.headers.get("content-length") ?? 0) > MAX_ENVELOPE_BYTES) {
    return new NextResponse(null, { status: 413 });
  }
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > MAX_ENVELOPE_BYTES) return new NextResponse(null, { status: 413 });

  // The envelope header (first line, JSON) names the DSN; it must be ours.
  const newline = body.indexOf(10);
  const configured = new URL(dsn);
  try {
    const header = JSON.parse(new TextDecoder().decode(body.subarray(0, newline === -1 ? body.byteLength : newline)));
    const sent = new URL(header.dsn);
    if (sent.host !== configured.host || sent.pathname !== configured.pathname) return notFound();
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  const projectId = configured.pathname.replace(/^\/+|\/+$/g, "");
  const upstream = await fetch(`${configured.protocol}//${configured.host}/api/${projectId}/envelope/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-sentry-envelope" },
    body,
  }).catch((err: unknown) => {
    logger.warn({ err }, "Browser envelope forward failed");
    return null;
  });
  if (!upstream) return new NextResponse(null, { status: 502 });
  if (!upstream.ok) logger.warn({ status: upstream.status }, "Browser envelope rejected upstream");
  return new NextResponse(null, { status: upstream.status });
}

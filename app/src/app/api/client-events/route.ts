import { NextResponse } from "next/server";
import { getSentryBrowserConfig } from "@/lib/sentry-client-config";
import { createLogger } from "@/lib/logger/index";

export const dynamic = "force-dynamic";

const logger = createLogger({ module: "client-events-api" }) as {
  warn: (data: unknown, msg?: string) => void;
};

// Above the browser SDK's compressed replay segments; anything larger is not ours.
const MAX_ENVELOPE_BYTES = 2 * 1024 * 1024;
// Passed back so the SDK backs off when the ingest host rate-limits.
const PASSED_HEADERS = ["x-sentry-rate-limits", "retry-after"];

/** Reads the body, or null once it passes the cap (chunked uploads send no Content-Length). */
async function readCapped(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  for (let read = await reader?.read(); reader && read && !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > MAX_ENVELOPE_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(read.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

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
  const body = await readCapped(request);
  if (!body) return new NextResponse(null, { status: 413 });

  // The envelope header (first line, JSON) names the DSN; it must be ours.
  const newline = body.indexOf(10);
  const configured = new URL(dsn);
  try {
    const header = JSON.parse(new TextDecoder().decode(body.subarray(0, newline === -1 ? body.byteLength : newline)));
    const sent = new URL(header.dsn);
    if (sent.host !== configured.host || sent.pathname !== configured.pathname || sent.username !== configured.username) {
      return notFound();
    }
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  // shortcut: assumes a path-less DSN (sentry.io); a self-hosted Sentry under a sub-path would need the prefix kept.
  const projectId = configured.pathname.replace(/^\/+|\/+$/g, "");
  const upstream = await fetch(`${configured.protocol}//${configured.host}/api/${projectId}/envelope/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-sentry-envelope" },
    body,
    signal: AbortSignal.timeout(10_000),
  }).catch((err: unknown) => {
    logger.warn({ err }, "Browser envelope forward failed");
    return null;
  });
  if (!upstream) return new NextResponse(null, { status: 502 });
  await upstream.body?.cancel();
  // 429 is routine quota back-off; the SDK reads the headers below.
  if (!upstream.ok && upstream.status !== 429) logger.warn({ status: upstream.status }, "Browser envelope rejected upstream");
  const headers = new Headers();
  for (const name of PASSED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new NextResponse(null, { status: upstream.status, headers });
}

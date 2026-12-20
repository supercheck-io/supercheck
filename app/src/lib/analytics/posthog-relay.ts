/**
 * Same-origin relay to PostHog EU, so tracker blocklists that match PostHog's hosts do not drop funnel events.
 * Used by the app route `/relay/[...path]` and the marketing site's Pages Function `docs/functions/relay`.
 * Only the two requests posthog-js makes with our config pass (the event upload and its remote config), and only
 * content headers go upstream: never cookies or other credentials. No imports, so the site can bundle it as is.
 */
export const RELAY_PATH = "/relay";

const API_HOST = "https://eu.i.posthog.com";
const ASSET_HOST = "https://eu-assets.i.posthog.com";
const MAX_BODY_BYTES = 1_000_000;
const FORWARDED_REQUEST_HEADERS = ["content-type", "content-encoding", "user-agent"];
const RETURNED_RESPONSE_HEADERS = ["content-type", "cache-control"];
const UPSTREAM_TIMEOUT_MS = 10_000;

/** The body, or null once it passes MAX_BODY_BYTES. Counts while streaming, so a chunked body with no length is capped too. */
async function readCapped(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Upstream URL for a relayed request, or null when the request is not one posthog-js makes. */
export function relayTarget(method: string, url: URL): string | null {
  if (!url.pathname.startsWith(`${RELAY_PATH}/`)) return null;
  const path = url.pathname.slice(RELAY_PATH.length + 1);
  if (method === "POST" && path === "e/") return `${API_HOST}/e/${url.search}`;
  if (method === "GET" && /^array\/phc_[A-Za-z0-9]+\/config(?:\.js)?$/.test(path)) return `${ASSET_HOST}/${path}${url.search}`;
  return null;
}

/**
 * Forwards the request to PostHog. `clientIp` is the visitor's address from the edge; PostHog needs it for the
 * cookieless daily hash (it discards the IP after hashing), or every visitor would count as the relay's own IP.
 */
export async function relay(request: Request, clientIp: string | null): Promise<Response> {
  const target = relayTarget(request.method, new URL(request.url));
  if (!target) return new Response("Not Found", { status: 404 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return new Response("Payload Too Large", { status: 413 });
  }

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (clientIp) headers.set("x-forwarded-for", clientIp);

  try {
    const body = request.method === "POST" ? await readCapped(request) : undefined;
    if (body === null) return new Response("Payload Too Large", { status: 413 });
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const out = new Headers();
    for (const name of RETURNED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) out.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  } catch {
    return new Response("Bad Gateway", { status: 502 });
  }
}

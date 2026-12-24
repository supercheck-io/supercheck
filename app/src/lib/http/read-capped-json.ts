import { NextResponse } from "next/server";

class NulCharacterError extends Error {}

function rejectNul(key: string, value: unknown) {
  if (key.includes("\u0000") || (typeof value === "string" && value.includes("\u0000"))) throw new NulCharacterError();
  return typeof value === "string" ? value.toWellFormed() : value;
}

function replaceNul(_key: string, value: unknown) {
  return typeof value === "string" ? value.replaceAll("\u0000", "\uFFFD").toWellFormed() : value;
}

/**
 * Reads a JSON body while enforcing the cap on the stream, so chunked bodies cannot skip Content-Length.
 * Postgres text cannot hold NUL, so by default a body with one is refused here instead of failing later as a 500.
 * Half of an emoji, left by a client that cuts text at a length, cannot be stored either and becomes U+FFFD.
 * `nul: "replace"` puts U+FFFD in its place, for senders that only pass on text they collected; `nul: "keep"` is for
 * routes that clean the text themselves.
 */
export async function readCappedJson(
  request: Request,
  maxBytes: number,
  options: { nul?: "replace" | "keep" } = {},
): Promise<{ tooLarge: true } | { tooLarge: false; data: unknown; nul?: true; invalid?: true }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true };

  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  // An empty body is `undefined` (callers may default it); unparseable JSON is `null` with `invalid`.
  if (received === 0) return { tooLarge: false, data: undefined };
  const reviver = options.nul === "keep" ? undefined : options.nul === "replace" ? replaceNul : rejectNul;
  try {
    // TextDecoder drops a UTF-8 byte-order mark, as Request.json() does.
    return { tooLarge: false, data: JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)), reviver) };
  } catch (error) {
    return error instanceof NulCharacterError ? { tooLarge: false, data: null, nul: true } : { tooLarge: false, data: null, invalid: true };
  }
}

/** Default cap for JSON request bodies; routes that carry scripts or other large content pass their own. */
export const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024;

function formatLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  return bytes >= 1024 ? `${Math.floor(bytes / 1024)} KiB` : `${bytes} bytes`;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `readCappedJson` for route handlers: the parsed JSON object, or the 413 / 400 response to return as is.
 * Only a JSON object is accepted (`null`, arrays and primitives are 400); `optional` turns an empty body into `{}`.
 * `body` is `any` like `Request.json()`, so it drops in where that was used.
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES,
  options: { nul?: "replace" | "keep"; optional?: boolean } = {},
): Promise<{ body: any } | NextResponse> {
  const read = await readCappedJson(request, maxBytes, options);
  if (read.tooLarge) return NextResponse.json({ error: `Request body too large: the limit is ${formatLimit(maxBytes)}` }, { status: 413 });
  if (read.nul) return NextResponse.json({ error: "Text fields must not contain NUL characters" }, { status: 400 });
  if (read.invalid) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  if (read.data === undefined && options.optional) return { body: {} };
  if (!isJsonObject(read.data)) return NextResponse.json({ error: "Request body must be a JSON object" }, { status: 400 });
  return { body: read.data };
}

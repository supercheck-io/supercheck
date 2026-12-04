import { NextResponse } from "next/server";

class NulCharacterError extends Error {}

function rejectNul(key: string, value: unknown) {
  if (key.includes("\u0000") || (typeof value === "string" && value.includes("\u0000"))) throw new NulCharacterError();
  return value;
}

/** Reads a JSON body while enforcing the cap on the stream, so chunked bodies cannot skip Content-Length. */
export async function readCappedJson(
  request: Request,
  maxBytes: number,
  options: { rejectNul?: boolean } = {},
): Promise<{ tooLarge: true } | { tooLarge: false; data: unknown; nul?: true }> {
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
  // An empty body is `undefined` (callers may default it); unparseable JSON is `null`.
  if (received === 0) return { tooLarge: false, data: undefined };
  try {
    // TextDecoder drops a UTF-8 byte-order mark, as Request.json() does.
    // Postgres text cannot hold NUL: routes that store strings as sent refuse it here as invalid JSON, not later as a 500.
    return { tooLarge: false, data: JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)), options.rejectNul ? rejectNul : undefined) };
  } catch (error) {
    return error instanceof NulCharacterError ? { tooLarge: false, data: null, nul: true } : { tooLarge: false, data: null };
  }
}

/**
 * `readCappedJson` for route handlers: the parsed body, or the 413 / 400 response to return as is.
 * `body` is `any` like `Request.json()`, so it drops in where that was used.
 */
export async function readJsonBody(request: Request, maxBytes: number, options: { rejectNul?: boolean } = {}): Promise<{ body: any } | NextResponse> {
  const read = await readCappedJson(request, maxBytes, options);
  if (read.tooLarge) return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  if (!read.tooLarge && read.nul) return NextResponse.json({ error: "Text fields must not contain NUL characters" }, { status: 400 });
  if (read.data == null) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  return { body: read.data };
}

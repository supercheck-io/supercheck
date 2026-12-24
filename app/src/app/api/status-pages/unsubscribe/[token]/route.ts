import { NextResponse } from "next/server";
import { isUnsubscribeTokenShape } from "@/lib/subscriber-tokens";
import { unsubscribeFromStatusPage } from "@/actions/unsubscribe-from-status-page";

/** Mail apps without one-click support open the List-Unsubscribe link in a browser. Link scanners do too, so this only shows the page. */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isUnsubscribeTokenShape(token)) return NextResponse.json({ error: "Invalid token" }, { status: 400 });
  // Relative, so it stays on the public address behind a proxy.
  return new Response(null, { status: 302, headers: { Location: `/status/unsubscribe/${token}` } });
}

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isUnsubscribeTokenShape(token)) return NextResponse.json({ error: "Invalid token" }, { status: 400 });
  // RFC 8058 allows urlencoded or multipart bodies, so parse rather than compare bytes.
  let value: FormDataEntryValue | null = null;
  try {
    value = (await request.formData()).get("List-Unsubscribe");
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
  if (typeof value !== "string" || value.trim() !== "One-Click") return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const result = await unsubscribeFromStatusPage(token);
  // 429 + Retry-After so a mailbox provider retries instead of treating the opt-out as failed.
  if ("rateLimited" in result && result.rateLimited) {
    return NextResponse.json(
      { success: false },
      { status: 429, headers: { "Retry-After": String(result.retryAfter) } },
    );
  }
  return NextResponse.json({ success: result.success }, { status: result.success ? 200 : 400 });
}

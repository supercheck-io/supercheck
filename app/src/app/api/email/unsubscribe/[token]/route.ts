import { NextResponse } from "next/server";
import { isUnsubscribeTokenShape } from "@/lib/subscriber-tokens";
import { unsubscribeFromNudges } from "@/actions/unsubscribe-from-nudges";

/** RFC 8058 one-click unsubscribe for setup reminders and tips. */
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
  const result = await unsubscribeFromNudges(token);
  // 429 + Retry-After so a mailbox provider retries instead of treating the opt-out as failed.
  if (result.rateLimited) {
    return NextResponse.json({ success: false }, { status: 429, headers: { "Retry-After": String(result.retryAfter) } });
  }
  // 503 so a temporary failure is retried rather than taken as a bad link.
  return NextResponse.json({ success: result.success }, { status: result.success ? 200 : result.unavailable ? 503 : 400 });
}

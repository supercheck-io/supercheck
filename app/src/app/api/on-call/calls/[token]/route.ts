import { NextResponse, type NextRequest } from "next/server";

import { safeErrorFields } from "@/lib/log-safe-error";
import { handleCallback } from "@/lib/on-call/call-answer";
import { signedByProvider } from "@/lib/on-call/phone-provider";
import { callbackUrl } from "@/lib/on-call/start-call";

const MAX_BODY_BYTES = 16 * 1024;

async function readForm(request: NextRequest): Promise<URLSearchParams | null> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  for (let received = 0; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((received += value.byteLength) > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/** The phone provider reports a pressed key or the end of a call. Nothing is looked up or changed before its signature, made over the public address of this app, is checked. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const forbidden = () => NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const signature = request.headers.get("x-twilio-signature");
    const { token } = await params;
    if (!signature || !/^[\w-]{43}$/.test(token)) return forbidden();
    const form = await readForm(request);
    if (!form || !signedByProvider(`${callbackUrl(token)}${new URL(request.url).search}`, form, signature)) return forbidden();
    return new NextResponse(await handleCallback(token, form), { headers: { "Content-Type": "text/xml", "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("On-call phone call report failed:", safeErrorFields(error));
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

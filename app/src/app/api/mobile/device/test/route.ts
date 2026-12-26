import { NextResponse } from "next/server";

import { requireMobileDevice } from "@/lib/mobile/device";
import { sendTestPush } from "@/lib/mobile/push-deliver";
import { scheduleReceiptCheck } from "@/lib/mobile/push-queue";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { checkAdminRateLimit } from "@/lib/session-security";

/** Sends a test alert to the phone that asks for it, with its own sound and quiet settings. `alarm`: sounds like an on-call page. */
export async function POST(request: Request) {
  try {
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    const current = await requireMobileDevice();
    if (current instanceof NextResponse) return current;
    const { pushToken } = current.device;
    if (!pushToken) return NextResponse.json({ error: "This phone could not connect for alerts. Check your network and try again.", code: "NO_PUSH_TOKEN" }, { status: 409 });
    const limit = await checkAdminRateLimit(current.user.id, "mobile_test_alert", 5, 5 * 60 * 1000);
    if (!limit.allowed) return NextResponse.json({ error: "Too many test alerts. Wait a few minutes." }, { status: 429 });

    const body = (await request.json().catch(() => null)) as { alarm?: unknown } | null;
    const result = await sendTestPush({ ...current.device, pushToken }, new Date(), body?.alarm === true);
    if (result === "gone") return NextResponse.json({ error: "This phone's notifications were reset. Open the app again, then retry.", code: "NO_PUSH_TOKEN" }, { status: 409 });
    if (result === "failed") return NextResponse.json({ error: "The test alert could not be delivered. Try again later." }, { status: 502 });
    await scheduleReceiptCheck([result]);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Mobile test alert error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not send the test alert" }, { status: 502 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { HEARD_ABOUT_VALUES, sanitizeAttribution } from "@/lib/attribution";
import { saveUserAttribution } from "@/lib/attribution-store";
import { checkSetupPersonaRateLimit } from "@/lib/sre/sre-rate-limiter";
import { rateLimitResponse, readJsonBody, rejectBearer, sessionUserId } from "@/lib/setup/route-guard";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";

const bodySchema = z
  .object({ heardAbout: z.enum(HEARD_ABOUT_VALUES).optional(), attribution: z.record(z.string(), z.unknown()).optional() })
  .strict();

/** Own row only: the user id comes from the session, never from the body. The first answer and first tags are kept. */
export async function PUT(request: NextRequest) {
  try {
    const bearer = rejectBearer(request);
    if (bearer) return bearer;
    const userId = await sessionUserId();
    if (userId instanceof NextResponse) return userId;
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    const limited = rateLimitResponse(await checkSetupPersonaRateLimit(userId));
    if (limited) return limited;
    const raw = await readJsonBody(request);
    if (raw instanceof NextResponse) return raw;
    const parsed = bodySchema.safeParse(raw.body);
    if (!parsed.success) return NextResponse.json({ error: "Invalid input" }, { status: 400 });
    // The tags came from a URL the person controls: sanitize them here again.
    const attribution = sanitizeAttribution(parsed.data.attribution);
    if (!parsed.data.heardAbout && !attribution) return NextResponse.json({ error: "Nothing to save" }, { status: 400 });
    await saveUserAttribution(userId, { attribution, heardAbout: parsed.data.heardAbout });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error saving how the user heard about us:", error instanceof Error ? error.message : "unknown");
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

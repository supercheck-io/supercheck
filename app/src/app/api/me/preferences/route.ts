import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { USER_PERSONAS } from "@/db/schema/project-setup";
import { getImpersonationState } from "@/lib/rbac/middleware";
import { checkSetupPersonaRateLimit, checkSetupReadRateLimit } from "@/lib/sre/sre-rate-limiter";
import { rateLimitResponse, readJsonBody, rejectBearer, sessionUserId } from "@/lib/setup/route-guard";
import { saveSetupEmailChoice } from "@/lib/setup/setup-email-choice";
import { getUserPreferences, setUserPersona } from "@/lib/setup/setup-state";
import { safeErrorFields } from "@/lib/log-safe-error";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";

const bodySchema = z.object({
  persona: z.enum(USER_PERSONAS).nullable(),
  /** The answer to setup reminders and tips; only sent where the question was shown. */
  setupEmails: z.boolean().optional(),
}).strict();

export async function GET(request: NextRequest) {
  try {
    const bearer = rejectBearer(request);
    if (bearer) return bearer;
    const userId = await sessionUserId();
    if (userId instanceof NextResponse) return userId;
    const limited = rateLimitResponse(await checkSetupReadRateLimit(userId));
    if (limited) return limited;
    return NextResponse.json(await getUserPreferences(userId));
  } catch (error) {
    console.error("Error reading user preferences:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** Own row only: the user id comes from the session, never from the body. */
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
    if (!parsed.success) return NextResponse.json({ error: "Invalid preferences" }, { status: 400 });
    const { persona, setupEmails } = parsed.data;
    // First, because saving the persona marks the question as answered and it is not shown again.
    if (setupEmails !== undefined) {
      const impersonation = await getImpersonationState();
      if (impersonation === "unknown") {
        return NextResponse.json({ error: "Could not verify your session. Please try again." }, { status: 503 });
      }
      // Only the person can answer this, not an admin who is impersonating them.
      if (impersonation !== "none") {
        return NextResponse.json({ error: "impersonated" }, { status: 403 });
      }
      await saveSetupEmailChoice(userId, setupEmails);
    }
    return NextResponse.json(await setUserPersona(userId, persona));
  } catch (error) {
    console.error("Error saving user preferences:", safeErrorFields(error));
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

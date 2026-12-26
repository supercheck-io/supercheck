import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";

import { session } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { allowDeviceAuthRequest } from "@/lib/auth/device-auth-rate-limit";
import { deviceJson, readDeviceBody } from "@/lib/auth/device-http";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { createLogger } from "@/lib/logger/pino-config";
import { buildMobileRedirect, CODE_CHALLENGE, createMobileCode, SIGN_IN_STATE } from "@/lib/mobile/sign-in";
import { isImpersonatedSession } from "@/lib/rbac/middleware";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { getCachedAuthSession } from "@/lib/session-cache";
import { db } from "@/utils/db";

const logger = createLogger({ module: "mobile-auth" });

/** POST /api/mobile/auth/authorize: the signed-in person lets the app that opened this page sign in as them. */
export async function POST(request: NextRequest) {
  if (!isMobileAppEnabled()) return deviceJson({ error: "not_found" }, 404);
  const crossOrigin = requireSameOriginRequest(request);
  if (crossOrigin) return crossOrigin;

  const current = await getCachedAuthSession();
  if (!current) return deviceJson({ error: "authentication_required" }, 401);
  // The phone's session would belong to the impersonated user and outlive the impersonation.
  if (await isImpersonatedSession()) return deviceJson({ error: "impersonation_not_allowed" }, 403);
  const userId = current.user.id;
  if (!(await allowDeviceAuthRequest([{ scope: "mobile-authorize-user", subject: userId, max: 20 }]))) {
    return deviceJson({ error: "rate_limited" }, 429, { "Retry-After": "60" });
  }

  const body = await readDeviceBody(request);
  if (!body || !CODE_CHALLENGE.test(body.code_challenge ?? "") || !SIGN_IN_STATE.test(body.state ?? "")) {
    return deviceJson({ error: "invalid_request" }, 400);
  }
  try {
    const [row] = await db.select({ id: session.id }).from(session).where(eq(session.token, current.session.token)).limit(1);
    if (!row) return deviceJson({ error: "authentication_required" }, 401);
    const code = await createMobileCode({ sessionId: row.id, codeChallenge: body.code_challenge });
    await logAuditEvent({ userId, action: "mobile_sign_in_approved", resource: "mobile_device", success: true });
    return deviceJson({ redirect_to: buildMobileRedirect(code, body.state) });
  } catch (error) {
    logger.error({ err: error }, "Mobile authorize failed");
    return deviceJson({ error: "server_error" }, 500);
  }
}

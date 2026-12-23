import { NextRequest } from "next/server";

import { logAuditEvent } from "@/lib/audit-logger";
import { allowDeviceAuthRequest } from "@/lib/auth/device-auth-rate-limit";
import { deviceJson } from "@/lib/auth/device-http";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { createLogger } from "@/lib/logger/pino-config";
import { CODE_CHALLENGE, CODE_VERIFIER, deviceInfoSchema, exchangeMobileCode, signSessionToken } from "@/lib/mobile/sign-in";
import { getClientIP } from "@/lib/session-security";
import { auth } from "@/utils/auth";

const logger = createLogger({ module: "mobile-auth" });

/** POST /api/mobile/auth/token: the app trades the code from the browser, plus its secret, for its own session. */
export async function POST(request: NextRequest) {
  if (!isMobileAppEnabled()) return deviceJson({ error: "not_found" }, 404);
  const ip = getClientIP(request.headers);
  // Without a trustworthy client IP everyone shares one bucket; keep that one generous.
  if (!(await allowDeviceAuthRequest([{ scope: "mobile-token-ip", subject: ip, max: ip === "unknown" ? 600 : 30 }]))) {
    return deviceJson({ error: "rate_limited" }, 429, { "Retry-After": "60" });
  }
  const read = await readJsonBody(request, 4096, { rejectNul: true });
  if (!("body" in read)) return read;
  const { code, code_verifier: codeVerifier } = read.body;
  const device = deviceInfoSchema.safeParse(read.body.device);
  // The code is 32 random bytes in base64url, the same shape as a challenge.
  if (typeof code !== "string" || !CODE_CHALLENGE.test(code) || typeof codeVerifier !== "string" || !CODE_VERIFIER.test(codeVerifier) || !device.success) {
    return deviceJson({ error: "invalid_request" }, 400);
  }
  try {
    const created = await exchangeMobileCode({
      code,
      codeVerifier,
      device: device.data,
      ipAddress: ip === "unknown" ? null : ip,
      userAgent: request.headers.get("user-agent"),
    });
    if (!created) return deviceJson({ error: "invalid_grant" }, 400);
    await logAuditEvent({
      userId: created.userId,
      action: "mobile_device_signed_in",
      resource: "mobile_device",
      resourceId: created.deviceId,
      metadata: { name: device.data.name, platform: device.data.platform },
      success: true,
    });
    const context = await auth.$context;
    return deviceJson({
      cookie: { name: context.authCookies.sessionToken.name, value: signSessionToken(created.token, context.secret) },
      deviceId: created.deviceId,
      expiresAt: created.expiresAt.toISOString(),
    });
  } catch (error) {
    logger.error({ err: error }, "Mobile sign-in failed");
    return deviceJson({ error: "server_error" }, 500);
  }
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, like, lt } from "drizzle-orm";
import { z } from "zod";

import { mobileDevices, session, user, verification } from "@/db/schema";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { db } from "@/utils/db";

/**
 * Sign-in for the mobile app: the browser signs the person in (so GitHub, Google, two-factor and captcha all work as
 * on the web), then hands the app a single-use code bound to a secret only the app knows (PKCE, RFC 7636).
 * A self-hosted server refuses this sign-in until its owner turns the app on, so it has no phone to alert before that.
 */
export const MOBILE_REDIRECT_URI = "supercheck://auth";
const CODE_TTL_MS = 2 * 60 * 1000;
const CODE_PREFIX = "mobile-code:";

/** A phone stays signed in this long after it was last opened. */
export const MOBILE_SESSION_DAYS = 90;
export const mobileSessionExpiry = (now: Date) => new Date(now.getTime() + MOBILE_SESSION_DAYS * 24 * 60 * 60 * 1000);

/** S256 challenge: 32 bytes in base64url. */
export const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
export const SIGN_IN_STATE = /^[A-Za-z0-9_-]{16,32}$/;
export const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export const deviceInfoSchema = z.object({
  name: z.string().trim().min(1).max(80),
  platform: z.enum(["ios", "android"]),
  appVersion: z.string().trim().max(32).optional(),
});
export type DeviceInfo = z.infer<typeof deviceInfoSchema>;

const sha256 = (value: string, encoding: "hex" | "base64url") => createHash("sha256").update(value).digest(encoding);

/** Records consent of one browser session. The code itself is never stored, only its hash. */
export async function createMobileCode(input: { sessionId: string; codeChallenge: string; now?: Date }): Promise<string> {
  const now = input.now ?? new Date();
  const code = randomBytes(32).toString("base64url");
  await db.delete(verification).where(and(like(verification.identifier, `${CODE_PREFIX}%`), lt(verification.expiresAt, now)));
  await db.insert(verification).values({
    identifier: `${CODE_PREFIX}${sha256(code, "hex")}`,
    value: JSON.stringify({ sessionId: input.sessionId, codeChallenge: input.codeChallenge }),
    expiresAt: new Date(now.getTime() + CODE_TTL_MS),
  });
  return code;
}

export function buildMobileRedirect(code: string, state: string): string {
  return `${MOBILE_REDIRECT_URI}?${new URLSearchParams({ code, state })}`;
}

export type MobileSession = { userId: string; deviceId: string; token: string; expiresAt: Date };

/**
 * Trades the code for a session of its own. The code is spent by the first attempt, right or wrong. The browser
 * session that approved it must still exist, so a password reset or "sign out everywhere" in between also voids it.
 */
export async function exchangeMobileCode(input: {
  code: string;
  codeVerifier: string;
  device: DeviceInfo;
  ipAddress: string | null;
  userAgent: string | null;
  now?: Date;
}): Promise<MobileSession | null> {
  const now = input.now ?? new Date();
  const [spent] = await db
    .delete(verification)
    .where(eq(verification.identifier, `${CODE_PREFIX}${sha256(input.code, "hex")}`))
    .returning({ value: verification.value, expiresAt: verification.expiresAt });
  if (!spent || spent.expiresAt <= now) return null;
  const { sessionId, codeChallenge } = JSON.parse(spent.value) as { sessionId: string; codeChallenge: string };
  const actual = Buffer.from(sha256(input.codeVerifier, "base64url"));
  const expected = Buffer.from(codeChallenge);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  const signedIn = await db.transaction(async (tx) => {
    // Locked, so a sign-out or password reset running now either ends it first or waits for this to finish.
    const [approver] = await tx
      .select({
        userId: session.userId,
        createdAt: session.createdAt,
        impersonatedBy: session.impersonatedBy,
        activeOrganizationId: session.activeOrganizationId,
        activeProjectId: session.activeProjectId,
      })
      .from(session)
      .where(and(eq(session.id, sessionId), gt(session.expiresAt, now)))
      .for("update")
      .limit(1);
    if (!approver || approver.impersonatedBy) return null;
    const [owner] = await tx.select({ banned: user.banned, banExpires: user.banExpires }).from(user).where(eq(user.id, approver.userId)).limit(1);
    if (!isCredentialOwnerActive(owner)) return null;

    const token = randomBytes(24).toString("base64url");
    const expiresAt = mobileSessionExpiry(now);
    const [created] = await tx
      .insert(session)
      .values({
        token,
        userId: approver.userId,
        expiresAt,
        // When the person last proved who they are, not when the phone was added: deleting an account or an
        // organization asks for a recent sign-in, and adding a phone from an old browser session is not one.
        createdAt: approver.createdAt,
        updatedAt: now,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent?.slice(0, 500) ?? null,
        activeOrganizationId: approver.activeOrganizationId,
        activeProjectId: approver.activeProjectId,
      })
      .returning({ id: session.id });
    const [device] = await tx
      .insert(mobileDevices)
      .values({
        userId: approver.userId,
        sessionId: created.id,
        name: input.device.name,
        platform: input.device.platform,
        appVersion: input.device.appVersion ?? null,
        lastSeenAt: now,
      })
      .returning({ id: mobileDevices.id });
    return { sessionId: created.id, userId: approver.userId, deviceId: device.id, token, expiresAt };
  });
  if (!signedIn) return null;
  // One that waited does not see the phone's new session. This lock is granted after it, so ask once more.
  const [stillApproved] = await db.select({ id: session.id }).from(session).where(and(eq(session.id, sessionId), gt(session.expiresAt, now))).for("update").limit(1);
  const { sessionId: phoneSessionId, ...result } = signedIn;
  if (stillApproved) return result;
  await db.delete(session).where(eq(session.id, phoneSessionId));
  return null;
}

/** The signed cookie value Better Auth reads: `<token>.<HMAC-SHA256>`, percent-encoded. */
export function signSessionToken(token: string, secret: string): string {
  return encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`);
}

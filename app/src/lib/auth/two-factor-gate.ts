import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie, expireCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import { createHMAC } from "@better-auth/utils/hmac";
import { eq } from "drizzle-orm";
import { db } from "@/utils/db";
import { verification } from "@/db/schema";

/**
 * Better Auth's twoFactor plugin challenges only password sign-in. This plugin gives GitHub/Google sign-in
 * (`/callback/:id`) the same challenge, using the plugin's own cookies and verification rows so its verify endpoints
 * finish the sign-in. `two-factor.db.spec.ts` pins these names: a Better Auth upgrade that changes them fails a test
 * instead of silently skipping the second factor.
 */
export const TWO_FACTOR_COOKIE = "two_factor";
export const TRUST_DEVICE_COOKIE = "trust_device";
const TRUST_DEVICE_MAX_AGE = 30 * 24 * 60 * 60;
const DELETE_ATTEMPTS = 3;
const CHALLENGE_MAX_AGE = 10 * 60;
export const CHALLENGE_PAGE = "/sign-in/two-factor";

type GateContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** A path-only continuation from the callback's redirect, so the challenge page never receives a foreign URL. */
export function continuationPath(location: string | null | undefined, appOrigin: string): string | null {
  if (!location) return null;
  try {
    const url = new URL(location, appOrigin);
    if (url.origin !== new URL(appOrigin).origin) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/** A valid trust-device cookie for this user: rotate it like the plugin does and skip the challenge. */
async function consumeTrustedDevice(ctx: GateContext, userId: string): Promise<boolean> {
  const attrs = ctx.context.createAuthCookie(TRUST_DEVICE_COOKIE, { maxAge: TRUST_DEVICE_MAX_AGE });
  const value = await ctx.getSignedCookie(attrs.name, ctx.context.secret);
  if (!value) return false;
  const [token, identifier] = value.split("!");
  const sign = (id: string) => createHMAC("SHA-256", "base64urlnopad").sign(ctx.context.secret, `${userId}!${id}`);
  if (token && identifier && token === (await sign(identifier))) {
    // Claim the grant by deleting it: a revocation that ran first leaves nothing to claim, so no new grant is written.
    const [record] = await db.delete(verification).where(eq(verification.identifier, identifier)).returning();
    if (record && record.value === userId && record.expiresAt > new Date()) {
      const next = `trust-device-${generateRandomString(32)}`;
      await ctx.context.internalAdapter.createVerificationValue({
        value: userId,
        identifier: next,
        expiresAt: new Date(Date.now() + TRUST_DEVICE_MAX_AGE * 1000),
      });
      await ctx.setSignedCookie(attrs.name, `${await sign(next)}!${next}`, ctx.context.secret, attrs.attributes);
      return true;
    }
  }
  expireCookie(ctx, attrs);
  return false;
}

async function startChallenge(ctx: GateContext, userId: string): Promise<void> {
  const cookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE, { maxAge: CHALLENGE_MAX_AGE });
  const identifier = `2fa-${generateRandomString(20)}`;
  const expiresAt = new Date(Date.now() + CHALLENGE_MAX_AGE * 1000);
  await ctx.context.internalAdapter.createVerificationValue({ value: userId, identifier, expiresAt });
  await ctx.context.internalAdapter.createVerificationValue({ value: "0", identifier: `2fa-attempts-${identifier}`, expiresAt });
  await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
}

export async function gateSocialSignIn(ctx: GateContext): Promise<void> {
  const created = ctx.context.newSession;
  if (!created?.user || !(created.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled) return;
  // Any failure while checking the trust cookie counts as untrusted, so the fail-closed path below still runs.
  const trusted = await consumeTrustedDevice(ctx, created.user.id).catch((error) => {
    ctx.context.logger.error("Trusted-device check failed", error instanceof Error ? error.name : "unknown error");
    return false;
  });
  if (trusted) return;

  // Fail closed: the session goes first, so nothing below can leave the user signed in without the second factor.
  deleteSessionCookie(ctx, true);
  ctx.context.setNewSession(null);
  const origin = ctx.context.baseURL ? new URL(ctx.context.baseURL).origin : "http://localhost";
  let deleted = false;
  for (let attempt = 0; attempt < DELETE_ATTEMPTS && !deleted; attempt++) {
    try {
      await ctx.context.internalAdapter.deleteSession(created.session.token);
      deleted = true;
    } catch (error) {
      ctx.context.logger.error("Two-factor gate could not delete the session", error instanceof Error ? error.name : "unknown error", created.user.id);
      if (attempt < DELETE_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  // The after-hook runner merges a thrown APIError's headers with the cookie expiry above, so the browser drops the
  // session cookie. The orphaned session row expires on its own; the logged user id lets an operator revoke it sooner.
  if (!deleted) throw ctx.redirect(`${origin}/sign-in?error=two_factor`);

  try {
    await startChallenge(ctx, created.user.id);
  } catch (error) {
    ctx.context.logger.error("Two-factor challenge could not start", error instanceof Error ? error.name : "unknown error");
    throw ctx.redirect(`${origin}/sign-in?error=two_factor`);
  }
  // The callback ends by throwing its redirect, so the location sits on the error or in the merged response headers.
  const returned = ctx.context.returned as { headers?: Headers } | undefined;
  const location = returned?.headers?.get?.("location") ?? ctx.context.responseHeaders?.get("location");
  const next = continuationPath(location, origin);
  throw ctx.redirect(`${origin}${CHALLENGE_PAGE}${next ? `?next=${encodeURIComponent(next)}` : ""}`);
}

export const twoFactorSocialGate = (): BetterAuthPlugin => ({
  id: "two-factor-social-gate",
  hooks: {
    after: [{ matcher: (context) => context.path === "/callback/:id", handler: createAuthMiddleware(gateSocialSignIn) }],
  },
});

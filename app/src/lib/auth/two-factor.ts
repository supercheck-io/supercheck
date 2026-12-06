import { APIError, getSessionFromCtx, isAPIError } from "better-auth/api";
import { symmetricDecrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import { and, eq, like, or } from "drizzle-orm";
import { db } from "@/utils/db";
import { session as sessionTable, twoFactor as twoFactorTable, user as userTable, verification } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { EmailService } from "@/lib/email-service";
import { renderTwoFactorChangeEmail, type TwoFactorChange } from "@/lib/email-renderer";
import type { AuthHookContext } from "@/lib/security/login-lockout-hooks";

/** Endpoints that change or reveal the second factor. Each needs proof the account holder is present. */
const SENSITIVE_PATHS = new Set([
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/generate-backup-codes",
  "/two-factor/get-totp-uri",
]);
/** A user without a password proves presence with a recent sign-in instead (OWASP: re-authenticate first). */
export const FRESH_SESSION_MS = 10 * 60 * 1000;

type SessionUser = { id: string; email: string; name?: string | null; twoFactorEnabled?: boolean | null };
/** Enrolment is the first successful verify-totp of a signed-in user who has no second factor yet. */
const enrolling = new WeakMap<object, SessionUser>();

async function hasPassword(ctx: AuthHookContext, userId: string): Promise<boolean> {
  const accounts = await ctx.context.internalAdapter.findAccounts(userId);
  return accounts.some((account) => account.providerId === "credential" && !!account.password);
}

/** The current authenticator code or an unused backup code. Read-only: disabling deletes the row anyway. */
async function verifyCurrentFactor(ctx: AuthHookContext, userId: string, code: string): Promise<boolean> {
  const row = await ctx.context.adapter.findOne<{ secret: string; backupCodes: string }>({
    model: "twoFactor",
    where: [{ field: "userId", value: userId }],
  });
  if (!row) return false;
  const key = ctx.context.secretConfig;
  if (/^\d{6}$/.test(code)) {
    const secret = await symmetricDecrypt({ key, data: row.secret });
    if (await createOTP(secret, { period: 30, digits: 6 }).verify(code)) return true;
  }
  try {
    const codes = JSON.parse(await symmetricDecrypt({ key, data: row.backupCodes })) as unknown;
    return Array.isArray(codes) && codes.includes(code);
  } catch {
    return false;
  }
}

/**
 * Before-hook rules around Better Auth's twoFactor plugin:
 * - ID-token social sign-in is refused: the app never uses it, and it would create a session with no second factor.
 * - Changing or revealing the factor needs a password (the plugin checks it) or, for a user without one, a sign-in
 *   in the last 10 minutes.
 * - Turning 2FA off also needs a current code, so a stolen session plus password cannot remove the factor.
 */
export async function twoFactorBefore(ctx: AuthHookContext): Promise<void> {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  if (ctx.path === "/sign-in/social" && body.idToken) {
    throw new APIError("BAD_REQUEST", { message: "Sign in with the provider's button instead" });
  }
  if (!ctx.path.startsWith("/two-factor/")) return;
  const session = await getSessionFromCtx(ctx);
  // An impersonating admin must not see or change the user's second factor.
  if (session?.session.impersonatedBy) {
    throw new APIError("FORBIDDEN", { message: "Not allowed while impersonating" });
  }
  if (ctx.path === "/two-factor/verify-totp") {
    if (session && !session.user.twoFactorEnabled) enrolling.set(ctx.context, session.user as SessionUser);
    return;
  }
  if (!SENSITIVE_PATHS.has(ctx.path) || !session) return; // Without a session the endpoint answers 401 itself.
  if (!(await hasPassword(ctx, session.user.id))) {
    const signedInAt = new Date(session.session.createdAt).getTime();
    if (Date.now() - signedInAt > FRESH_SESSION_MS) {
      throw new APIError("FORBIDDEN", { message: "Sign in again to continue", code: "SESSION_NOT_FRESH" });
    }
  }
  if (ctx.path === "/two-factor/disable") {
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!code || !(await verifyCurrentFactor(ctx, session.user.id, code))) {
      throw new APIError("BAD_REQUEST", { message: "Enter a current authenticator or backup code", code: "INVALID_CODE" });
    }
  }
}

/** Ends every other session of the user, keeping the one the request just created (enable and disable rotate it). */
async function revokeOtherSessions(ctx: AuthHookContext, userId: string): Promise<void> {
  const keep = ctx.context.newSession?.session.token;
  if (!keep) return; // No rotated session to keep: never sign the user out of the one they are using.
  const sessions = await ctx.context.internalAdapter.listSessions(userId);
  await Promise.all(sessions.filter((s) => s.token !== keep).map((s) => ctx.context.internalAdapter.deleteSession(s.token)));
}

/** Trusted-device rows skip the second factor for 30 days; remove them whenever the factor or password changes. */
export async function revokeTrustedDevices(userId: string, executor: Pick<typeof db, "delete"> = db): Promise<void> {
  await executor
    .delete(verification)
    .where(and(eq(verification.value, userId), or(like(verification.identifier, "trust-device-%"), like(verification.identifier, "2fa-%"))));
}

/**
 * Support reset for a user who lost their authenticator and backup codes, after support has verified who they are.
 * Treats the account as possibly compromised: removes the factor, trusted devices and every session in one
 * transaction. The caller then revokes CLI tokens and connected apps like a password reset does.
 * Returns false when the user had no second factor.
 */
export async function resetTwoFactor(userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const removed = await tx.delete(twoFactorTable).where(eq(twoFactorTable.userId, userId)).returning({ id: twoFactorTable.id });
    const [updated] = await tx
      .update(userTable)
      .set({ twoFactorEnabled: false, updatedAt: new Date() })
      .where(and(eq(userTable.id, userId), eq(userTable.twoFactorEnabled, true)))
      .returning({ id: userTable.id });
    if (removed.length === 0 && !updated) return false;
    await revokeTrustedDevices(userId, tx);
    await tx.delete(sessionTable).where(eq(sessionTable.userId, userId));
    return true;
  });
}

/** Audit and notify. Best effort: the change already happened, so a failed email or audit write must not fail the request. */
export async function recordTwoFactorChange(
  user: { id: string; email: string; name?: string | null },
  change: TwoFactorChange,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await logAuditEvent({ userId: user.id, action: `two_factor_${change}`, resource: "authentication", success: true, metadata });
  // Off the request path, like the password-reset email: the change is done whether or not the email goes out.
  void sendTwoFactorChangeEmail(user, change);
}

async function sendTwoFactorChangeEmail(user: { email: string }, change: TwoFactorChange): Promise<void> {
  try {
    const origin = (process.env.NEXT_PUBLIC_APP_URL || process.env.BETTER_AUTH_URL || "").replace(/\/+$/, "");
    const content = await renderTwoFactorChangeEmail({ change, userEmail: user.email, resetUrl: `${origin}/forgot-password` });
    const result = await EmailService.getInstance().sendEmail({ to: user.email, subject: content.subject, text: content.text, html: content.html });
    if (!result.success) console.error("Failed to send two-factor change email:", result.error);
  } catch (error) {
    console.error("Failed to send two-factor change email:", error);
  }
}

export async function twoFactorAfter(ctx: AuthHookContext): Promise<void> {
  const failed = isAPIError(ctx.context.returned);
  const enrollingUser = enrolling.get(ctx.context);
  enrolling.delete(ctx.context);
  if (failed) return;

  if (ctx.path === "/two-factor/verify-totp" && enrollingUser) {
    await revokeOtherSessions(ctx, enrollingUser.id);
    await recordTwoFactorChange(enrollingUser, "enabled");
    return;
  }
  if (ctx.path !== "/two-factor/disable" && ctx.path !== "/two-factor/generate-backup-codes") return;
  const user = (ctx.context.newSession?.user ?? (await getSessionFromCtx(ctx))?.user) as SessionUser | undefined;
  if (!user) return;
  if (ctx.path === "/two-factor/disable") {
    await revokeOtherSessions(ctx, user.id);
    await revokeTrustedDevices(user.id);
    await recordTwoFactorChange(user, "disabled");
  } else {
    await recordTwoFactorChange(user, "backup_codes");
  }
}

/**
 * Paths allowed to create a session for a user with 2FA on. Everything else fails closed, so a sign-in route added by
 * a future Better Auth version or plugin cannot skip the second factor.
 * - The verify endpoints are the second factor; enable and disable rotate an already verified session.
 * - /sign-in/email and /callback/:id create the session, then their gates delete it and start the challenge.
 * - /admin/impersonate-user is a super-admin action, and the auth route refuses /two-factor/* while impersonating.
 */
const SESSION_PATHS_FOR_TWO_FACTOR_USERS = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/two-factor/enable",
  "/two-factor/disable",
  "/sign-in/email",
  "/callback/:id",
  "/admin/impersonate-user",
]);

/**
 * `databaseHooks.session.create.before`: refuse a session for a 2FA user unless the path is known to handle the second
 * factor, or the request already holds a session of that same user (password change and email-change flows rotate it).
 */
export async function allowSessionForTwoFactorUser(
  session: { userId: string },
  ctx: AuthHookContext | null | undefined,
): Promise<boolean> {
  if (!ctx) return true; // Server-internal creation with no request.
  if (SESSION_PATHS_FOR_TWO_FACTOR_USERS.has(ctx.path)) return true;
  const user = await ctx.context.internalAdapter.findUserById(session.userId);
  if (!(user as SessionUser | null)?.twoFactorEnabled) return true;
  const current = await getSessionFromCtx(ctx).catch(() => null);
  return current?.user.id === session.userId;
}
